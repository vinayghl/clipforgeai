import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createMediaToken, isValidId } from './auth.ts';
import {
  detectHighlightsFromTranscript,
  extractReadableGeminiError,
  generateYouTubeClipMetadata,
  transcribeAudioChunks,
  type TranscriptSegment,
} from './geminiPipeline.ts';
import { sliceRelativeSubtitleCues } from './jobs.ts';
import {
  analyzeVideoFraming,
  detectMediaBoundaryMarkers,
  extractAudioChunksForTranscription,
  extractFrameAtTimestamp,
  extractPreviewThumbnail,
  generateAssSubtitleFile,
  probeVideoFile,
  renderVerticalClipWithEffects,
  validateRenderedClipFile,
} from './media.ts';
import {
  evaluatePublishEligibility,
  findDuplicatePublishedClip,
  findFirstAvailableMusicTrack,
  getAutomationSettings,
  recordPublishedClip,
  type ServerAutomationSettings,
} from './publishGuard.ts';
import {
  setScheduleCompletionListener,
  upsertServerScheduleItem,
  type ServerScheduleItem,
} from './scheduler.ts';
import type { StorageProvider } from './storage.ts';
import { uploadClipToYouTubeResumable } from './youtubeApi.ts';

export type AutoPipelineStage =
  | 'UPLOADED'
  | 'QUEUED'
  | 'ANALYZING VIDEO'
  | 'TRANSCRIBING'
  | 'FINDING HIGHLIGHTS'
  | 'GENERATING CLIPS'
  | 'ADDING SUBTITLES'
  | 'EDITING AND RENDERING'
  | 'GENERATING METADATA'
  | 'UPLOADING TO YOUTUBE'
  | 'PUBLISHED';

export interface AutoPipelineClipItem {
  clipId: string;
  index: number;
  stage: AutoPipelineStage;
  status: 'queued' | 'processing' | 'waiting_schedule' | 'published' | 'rendered_only' | 'failed';
  progress: number;
  startTime: number;
  endTime: number;
  duration: number;
  highlightScore: number;
  reason: string;
  title: string;
  description: string;
  hashtags: string[];
  keywords: string[];
  transcriptSnippet?: string;
  filePath?: string;
  thumbnailPath?: string;
  mediaToken?: string;
  youtubeVideoId?: string;
  watchUrl?: string;
  scheduleId?: string;
  scheduledFor?: string;
  retryCount: number;
  errorMessage?: string;
  updatedAt: number;
}

export interface AutoPipelineLogEntry {
  at: number;
  stage: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
  clipId?: string;
}

export interface AutoPipelineJob {
  jobId: string;
  uid: string;
  sourceVideoId: string;
  sourceVideoName: string;
  stage: AutoPipelineStage;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed';
  progress: number;
  durationSeconds: number;
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  thumbnailPath?: string;
  videoMediaToken?: string;
  detectedHighlightsCount: number;
  clipsGeneratedCount: number;
  clipsPublishedCount: number;
  retryCount: number;
  errorMessage?: string;
  transcriptSegments?: TranscriptSegment[];
  clips: AutoPipelineClipItem[];
  logs: AutoPipelineLogEntry[];
  createdAt: number;
  updatedAt: number;
}

interface UserPipelineFile {
  uid: string;
  jobs: AutoPipelineJob[];
}

const PIPELINE_DIR = path.resolve(process.cwd(), './data/pipeline');
const activeWorkers = new Set<string>();
const writeLocks = new Map<string, Promise<void>>();

function getUserPipelineFile(uid: string): string {
  if (!isValidId(uid)) {
    throw new Error('Invalid uid.');
  }
  const resolved = path.resolve(PIPELINE_DIR, `${uid}.json`);
  if (!resolved.startsWith(PIPELINE_DIR + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  return resolved;
}

async function withUserLock<T>(uid: string, fn: () => Promise<T>): Promise<T> {
  const prev = writeLocks.get(uid) || Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  writeLocks.set(uid, prev.then(() => current));
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

async function readUserPipelines(uid: string): Promise<UserPipelineFile> {
  const filePath = getUserPipelineFile(uid);
  if (!fs.existsSync(filePath)) {
    return { uid, jobs: [] };
  }
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as UserPipelineFile;
    return { uid, jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [] };
  } catch {
    return { uid, jobs: [] };
  }
}

async function writeUserPipelines(data: UserPipelineFile): Promise<void> {
  await fsp.mkdir(PIPELINE_DIR, { recursive: true });
  const filePath = getUserPipelineFile(data.uid);
  const tmpPath = `${filePath}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmpPath, filePath);
}

async function mutateJob(
  uid: string,
  jobId: string,
  mutator: (job: AutoPipelineJob) => void
): Promise<AutoPipelineJob | null> {
  return withUserLock(uid, async () => {
    const state = await readUserPipelines(uid);
    const job = state.jobs.find((j) => j.jobId === jobId);
    if (!job) return null;
    mutator(job);
    job.updatedAt = Date.now();
    await writeUserPipelines(state);
    return job;
  });
}

function appendLog(
  job: AutoPipelineJob,
  entry: Omit<AutoPipelineLogEntry, 'at'>
): void {
  job.logs.unshift({
    at: Date.now(),
    ...entry,
  });
  if (job.logs.length > 80) {
    job.logs = job.logs.slice(0, 80);
  }
}

function refreshJobCounters(job: AutoPipelineJob): void {
  job.detectedHighlightsCount = job.clips.length;
  job.clipsGeneratedCount = job.clips.filter(
    (c) => Boolean(c.filePath) && c.stage !== 'GENERATING CLIPS' && c.stage !== 'ADDING SUBTITLES'
  ).length;
  job.clipsPublishedCount = job.clips.filter((c) => c.status === 'published').length;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientYouTubeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /500|502|503|504|ECONNRESET|ETIMEDOUT|fetch failed|temporarily/i.test(msg);
}

function isQuotaYouTubeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return /quotaExceeded|uploadLimitExceeded|rateLimitExceeded|429/i.test(msg);
}

export async function listAutoPipelineJobs(uid: string): Promise<AutoPipelineJob[]> {
  const data = await readUserPipelines(uid);
  // Refresh short-lived media tokens for playback when listing
  return data.jobs.map((job) => ({
    ...job,
    videoMediaToken: createMediaToken(uid, job.sourceVideoId, 7200),
    clips: job.clips.map((c) => ({
      ...c,
      mediaToken: c.filePath ? createMediaToken(uid, c.clipId, 7200) : c.mediaToken,
    })),
  }));
}

export async function getAutoPipelineJob(uid: string, jobId: string): Promise<AutoPipelineJob | null> {
  const jobs = await listAutoPipelineJobs(uid);
  return jobs.find((j) => j.jobId === jobId) ?? null;
}

export async function deleteAutoPipelineJobsForVideo(uid: string, videoId: string): Promise<void> {
  await withUserLock(uid, async () => {
    const state = await readUserPipelines(uid);
    state.jobs = state.jobs.filter((j) => j.sourceVideoId !== videoId);
    await writeUserPipelines(state);
  });
}

export async function enqueueAutoPipelineForVideo(input: {
  uid: string;
  sourceVideoId: string;
  sourceVideoName: string;
  storage: StorageProvider;
}): Promise<AutoPipelineJob> {
  if (!isValidId(input.uid) || !isValidId(input.sourceVideoId)) {
    throw new Error('Invalid uid or videoId.');
  }

  const jobId = `auto_${crypto.randomUUID().replace(/-/g, '')}`;
  const now = Date.now();

  const initialJob: AutoPipelineJob = {
    jobId,
    uid: input.uid,
    sourceVideoId: input.sourceVideoId,
    sourceVideoName: input.sourceVideoName,
    stage: 'QUEUED',
    status: 'queued',
    progress: 5,
    durationSeconds: 0,
    videoMediaToken: createMediaToken(input.uid, input.sourceVideoId, 7200),
    detectedHighlightsCount: 0,
    clipsGeneratedCount: 0,
    clipsPublishedCount: 0,
    retryCount: 0,
    clips: [],
    logs: [
      {
        at: now,
        stage: 'UPLOADED',
        level: 'info',
        message: `Uploaded "${input.sourceVideoName}" to persistent storage and queued automatic pipeline.`,
      },
    ],
    createdAt: now,
    updatedAt: now,
  };

  await withUserLock(input.uid, async () => {
    const state = await readUserPipelines(input.uid);
    // Avoid duplicate active auto jobs for same source video
    const activeExisting = state.jobs.find(
      (j) =>
        j.sourceVideoId === input.sourceVideoId &&
        (j.status === 'queued' || j.status === 'running')
    );
    if (activeExisting) {
      return;
    }
    state.jobs.unshift(initialJob);
    if (state.jobs.length > 40) {
      state.jobs = state.jobs.slice(0, 40);
    }
    await writeUserPipelines(state);
  });

  const persisted = await getAutoPipelineJob(input.uid, jobId);
  const jobToRun = persisted || initialJob;

  scheduleWorkerExecution(jobToRun.uid, jobToRun.jobId, input.storage);
  return jobToRun;
}

export async function retryAutoPipelineJob(
  uid: string,
  jobId: string,
  storage: StorageProvider
): Promise<AutoPipelineJob> {
  const updated = await mutateJob(uid, jobId, (job) => {
    job.retryCount += 1;
    job.status = 'queued';
    job.errorMessage = '';
    for (const clip of job.clips) {
      if (clip.status === 'failed') {
        clip.status = 'queued';
        clip.errorMessage = '';
      }
    }
    appendLog(job, {
      stage: job.stage,
      level: 'info',
      message: `Manual retry #${job.retryCount} triggered safely (skipping already-published clips).`,
    });
  });

  if (!updated) {
    throw new Error('Automation job not found.');
  }

  scheduleWorkerExecution(uid, jobId, storage);
  return updated;
}

function scheduleWorkerExecution(uid: string, jobId: string, storage: StorageProvider): void {
  const key = `${uid}:${jobId}`;
  if (activeWorkers.has(key)) return;
  activeWorkers.add(key);

  void executeAutoPipelineJob(uid, jobId, storage).finally(() => {
    activeWorkers.delete(key);
  });
}

async function executeAutoPipelineJob(
  uid: string,
  jobId: string,
  storage: StorageProvider
): Promise<void> {
  let audioDir = '';

  try {
    const initial = await getAutoPipelineJob(uid, jobId);
    if (!initial) return;

    const settings = await getAutomationSettings(uid);
    const videoPath = await storage.findUserVideoFile(uid, initial.sourceVideoId);
    if (!videoPath) {
      throw new Error('Source video file not found on server storage.');
    }

    // STAGE: ANALYZING VIDEO
    await mutateJob(uid, jobId, (job) => {
      job.status = 'running';
      job.stage = 'ANALYZING VIDEO';
      job.progress = 12;
      appendLog(job, {
        stage: 'ANALYZING VIDEO',
        level: 'info',
        message: 'Running FFprobe inspection, preview extraction, and audio/scene boundary analysis.',
      });
    });

    const probe = await probeVideoFile(videoPath);
    if (!probe.hasAudio) {
      throw new Error('Source video contains no audio stream for speech transcription.');
    }
    if (probe.duration < 5) {
      throw new Error('Source video must be at least 5 seconds long.');
    }

    const thumbPath = storage.getThumbnailPath(uid, initial.sourceVideoId);
    let thumbnailRelPath = '';
    try {
      await extractPreviewThumbnail(videoPath, thumbPath, probe.duration);
      thumbnailRelPath = `/thumbnails/${uid}/${initial.sourceVideoId}.jpg`;
    } catch {
      // Optional thumbnail fallback
    }

    audioDir = await storage.getTempAudioDir(uid, initial.sourceVideoId);
    const [audioChunks, markers] = await Promise.all([
      extractAudioChunksForTranscription(videoPath, audioDir, probe.duration),
      detectMediaBoundaryMarkers(videoPath),
    ]);

    await mutateJob(uid, jobId, (job) => {
      job.durationSeconds = probe.duration;
      job.width = probe.width;
      job.height = probe.height;
      job.fps = probe.fps;
      job.codec = probe.codec;
      job.thumbnailPath = thumbnailRelPath;
      job.progress = 24;
    });

    // Reuse cached transcript/highlights if recovering after highlight detection
    let latestJob = (await getAutoPipelineJob(uid, jobId))!;
    let segments = latestJob.transcriptSegments || [];

    if (segments.length === 0) {
      // STAGE: TRANSCRIBING
      await mutateJob(uid, jobId, (job) => {
        job.stage = 'TRANSCRIBING';
        job.progress = 32;
        appendLog(job, {
          stage: 'TRANSCRIBING',
          level: 'info',
          message: `Transcribing ${audioChunks.length} audio segment(s) with timestamp alignment.`,
        });
      });

      segments = await transcribeAudioChunks(audioChunks);
      await mutateJob(uid, jobId, (job) => {
        job.transcriptSegments = segments;
        job.progress = 46;
        appendLog(job, {
          stage: 'TRANSCRIBING',
          level: 'success',
          message: `Speech transcription complete (${segments.length} timestamped segments).`,
        });
      });
    }

    // Clear temp audio chunks immediately once transcription finishes
    if (audioDir) {
      await fsp.rm(audioDir, { recursive: true, force: true }).catch(() => undefined);
      audioDir = '';
    }

    latestJob = (await getAutoPipelineJob(uid, jobId))!;
    if (latestJob.clips.length === 0) {
      // STAGE: FINDING HIGHLIGHTS
      await mutateJob(uid, jobId, (job) => {
        job.stage = 'FINDING HIGHLIGHTS';
        job.progress = 52;
        appendLog(job, {
          stage: 'FINDING HIGHLIGHTS',
          level: 'info',
          message: `Analyzing scenes, pacing, and transcript for up to ${settings.maxClipsPerVideo} highlights (score >= ${settings.minQualityScore}).`,
        });
      });

      const highlights = await detectHighlightsFromTranscript({
        segments,
        videoDuration: probe.duration,
        markers,
        maxClips: settings.maxClipsPerVideo,
        minDuration: settings.minClipDuration,
        maxDuration: settings.maxClipDuration,
        minQualityScore: settings.minQualityScore,
      });

      await mutateJob(uid, jobId, (job) => {
        job.clips = highlights.map((h, idx) => ({
          clipId: `clip_${crypto.randomUUID().replace(/-/g, '')}`,
          index: idx + 1,
          stage: 'GENERATING CLIPS',
          status: 'queued',
          progress: 0,
          startTime: h.startTime,
          endTime: h.endTime,
          duration: h.duration,
          highlightScore: h.highlightScore,
          reason: h.reason,
          title: h.title,
          description: h.description,
          hashtags: ['#Shorts'],
          keywords: [],
          retryCount: 0,
          updatedAt: Date.now(),
        }));
        refreshJobCounters(job);
        job.progress = 58;
        appendLog(job, {
          stage: 'FINDING HIGHLIGHTS',
          level: 'success',
          message: `Selected ${job.clips.length} non-overlapping highlight(s). Starting independent streaming editing & publishing.`,
        });
      });
    }

    // Optional background music resolution once per job
    const musicPath = settings.backgroundMusicEnabled
      ? await findFirstAvailableMusicTrack(uid, settings.defaultMusicTrackId)
      : null;

    if (settings.backgroundMusicEnabled && !musicPath) {
      await mutateJob(uid, jobId, (job) => {
        appendLog(job, {
          stage: 'EDITING AND RENDERING',
          level: 'warning',
          message: 'Background music enabled, but no licensed tracks found in Music Library — rendering normalized voice-only audio.',
        });
      });
    }

    // STREAMING PER-CLIP LOOP: Edit, generate metadata, validate & IMMEDIATELY publish Clip 1 before starting Clip 2!
    const snapshotAfterHighlights = (await getAutoPipelineJob(uid, jobId))!;
    const totalClips = snapshotAfterHighlights.clips.length;

    for (let i = 0; i < totalClips; i += 1) {
      const currentJobState = (await getAutoPipelineJob(uid, jobId))!;
      const clipItem = currentJobState.clips[i];
      if (!clipItem) continue;

      if (clipItem.status === 'published' || clipItem.status === 'waiting_schedule') {
        continue;
      }

      await processSingleClipIndependently({
        uid,
        jobId,
        clipIndex: i,
        totalClips,
        clip: clipItem,
        sourceVideoId: currentJobState.sourceVideoId,
        videoPath,
        videoWidth: probe.width,
        videoHeight: probe.height,
        hasAudio: probe.hasAudio,
        segments,
        musicPath,
        settings,
        storage,
      });
    }

    // Final job status aggregation
    await mutateJob(uid, jobId, (job) => {
      refreshJobCounters(job);
      const anyFailed = job.clips.some((c) => c.status === 'failed');
      const allPublished = job.clips.length > 0 && job.clips.every((c) => c.status === 'published');
      const anyPublished = job.clips.some((c) => c.status === 'published');
      const anyWaiting = job.clips.some((c) => c.status === 'waiting_schedule');

      if (anyFailed && !anyPublished && job.clipsGeneratedCount === 0) {
        job.status = 'failed';
      } else if (anyFailed) {
        job.status = 'partial';
      } else {
        job.status = 'completed';
      }

      if (allPublished) {
        job.stage = 'PUBLISHED';
        job.progress = 100;
      } else if (anyWaiting || anyPublished) {
        job.stage = 'UPLOADING TO YOUTUBE';
        job.progress = 96;
      } else {
        job.stage = 'EDITING AND RENDERING';
        job.progress = 100;
      }

      appendLog(job, {
        stage: job.stage,
        level: anyFailed ? 'warning' : 'success',
        message: `Pipeline pass complete: ${job.clipsGeneratedCount}/${job.detectedHighlightsCount} clips rendered, ${job.clipsPublishedCount} published to YouTube.`,
      });
    });
  } catch (err) {
    const message = extractReadableGeminiError(err) || 'Autonomous pipeline failed.';
    await mutateJob(uid, jobId, (job) => {
      job.status = 'failed';
      job.errorMessage = message;
      appendLog(job, {
        stage: job.stage,
        level: 'error',
        message,
      });
    });
  } finally {
    if (audioDir) {
      await fsp.rm(audioDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function processSingleClipIndependently(params: {
  uid: string;
  jobId: string;
  clipIndex: number;
  totalClips: number;
  clip: AutoPipelineClipItem;
  sourceVideoId: string;
  videoPath: string;
  videoWidth: number;
  videoHeight: number;
  hasAudio: boolean;
  segments: TranscriptSegment[];
  musicPath: string | null;
  settings: ServerAutomationSettings;
  storage: StorageProvider;
}): Promise<void> {
  const {
    uid,
    jobId,
    clipIndex,
    totalClips,
    clip,
    sourceVideoId,
    videoPath,
    videoWidth,
    videoHeight,
    hasAudio,
    segments,
    musicPath,
    settings,
    storage,
  } = params;

  const updateClip = async (
    patch: Partial<AutoPipelineClipItem>,
    jobStage?: AutoPipelineStage,
    log?: Omit<AutoPipelineLogEntry, 'at'>
  ) => {
    await mutateJob(uid, jobId, (job) => {
      const target = job.clips[clipIndex];
      if (!target) return;
      Object.assign(target, patch, { updatedAt: Date.now() });
      if (jobStage) job.stage = jobStage;
      refreshJobCounters(job);
      const basePct = 58;
      const doneFraction = (clipIndex + (patch.progress ?? target.progress) / 100) / Math.max(1, totalClips);
      job.progress = Math.min(99, Math.round(basePct + doneFraction * 41));
      if (log) appendLog(job, { ...log, clipId: target.clipId });
    });
  };

  try {
    const outputClipPath = storage.getClipOutputPath(uid, clip.clipId);
    const outputAssPath = storage.getClipSubtitlePath(uid, clip.clipId);
    const outputThumbPath = storage.getClipThumbnailPath(uid, clip.clipId);

    const alreadyRendered = fs.existsSync(outputClipPath) && clip.filePath;

    if (!alreadyRendered) {
      // 1) GENERATING CLIPS (smart subject-preserving framing)
      await updateClip(
        { stage: 'GENERATING CLIPS', status: 'processing', progress: 15, errorMessage: '' },
        'GENERATING CLIPS',
        {
          stage: 'GENERATING CLIPS',
          level: 'info',
          message: `Clip ${clip.index}/${totalClips} ("${clip.title}"): analyzing framing for 9:16 1080×1920 conversion.`,
        }
      );

      const framingPlan = await analyzeVideoFraming(
        videoPath,
        videoWidth,
        videoHeight,
        clip.startTime,
        clip.duration
      );

      // 2) ADDING SUBTITLES (speech-synced word-highlighted ASS)
      await updateClip(
        { stage: 'ADDING SUBTITLES', progress: 35 },
        'ADDING SUBTITLES'
      );

      const cues = sliceRelativeSubtitleCues(segments, clip.startTime, clip.endTime);
      const transcriptSnippet = cues.map((c) => c.text).join(' ').slice(0, 900);
      let assPathToBurn: string | null = null;
      if (cues.length > 0) {
        await generateAssSubtitleFile(outputAssPath, cues, settings.defaultSubtitleStyle);
        assPathToBurn = outputAssPath;
      }

      // 3) EDITING AND RENDERING (vertical render + noise reduction + loudnorm + optional music + thumbnail + validation)
      await updateClip(
        { stage: 'EDITING AND RENDERING', progress: 55, transcriptSnippet },
        'EDITING AND RENDERING'
      );

      const tempRenderPath = `${outputClipPath}.auto.mp4`;
      await renderVerticalClipWithEffects({
        sourceVideoPath: videoPath,
        outputClipPath: tempRenderPath,
        startTime: clip.startTime,
        duration: clip.duration,
        hasAudio,
        framingMode: framingPlan.framingMode,
        cropXNormalized: framingPlan.cropXNormalized,
        enableNoiseReduction: true,
        subtitleAssPath: assPathToBurn,
        musicTrackPath: musicPath,
        musicVolume: 0.16,
      });

      await validateRenderedClipFile(tempRenderPath);
      await fsp.rename(tempRenderPath, outputClipPath);

      const thumbTime = Math.min(2.5, Math.max(0.4, clip.duration * 0.22));
      await extractFrameAtTimestamp(outputClipPath, outputThumbPath, thumbTime).catch(() => undefined);

      await updateClip({
        progress: 70,
        filePath: `/processed/${uid}/${clip.clipId}.mp4`,
        thumbnailPath: `/thumbnails/${uid}/${clip.clipId}.jpg`,
        mediaToken: createMediaToken(uid, clip.clipId, 7200),
        transcriptSnippet,
      });
    }

    // 4) GENERATING METADATA
    await updateClip(
      { stage: 'GENERATING METADATA', progress: 78 },
      'GENERATING METADATA'
    );

    let title = clip.title;
    let description = clip.description;
    let hashtags = clip.hashtags.length > 0 ? clip.hashtags : ['#Shorts'];
    let keywords = clip.keywords;

    if (settings.autoMetadataEnabled) {
      try {
        const meta = await generateYouTubeClipMetadata({
          clipTitle: clip.title,
          clipDescription: clip.description,
          reason: clip.reason,
          transcriptSnippet: clip.transcriptSnippet,
        });
        title = meta.title;
        description = meta.description;
        hashtags = meta.hashtags;
        keywords = meta.keywords;
      } catch (metaErr) {
        // Non-fatal fallback to highlight draft if metadata generation hits transient limit
        await mutateJob(uid, jobId, (job) => {
          appendLog(job, {
            stage: 'GENERATING METADATA',
            level: 'warning',
            clipId: clip.clipId,
            message: `Using highlight title fallback for Clip ${clip.index}: ${extractReadableGeminiError(metaErr)}`,
          });
        });
      }
    }

    const fullDescription = [description, '', hashtags.join(' ')].filter(Boolean).join('\n').trim();
    const tags = Array.from(
      new Set(['Shorts', ...hashtags.map((h) => h.replace(/^#/, '')), ...keywords])
    ).slice(0, 20);

    await updateClip({
      title,
      description,
      hashtags,
      keywords,
      progress: 84,
    });

    // 5) UPLOADING TO YOUTUBE (Immediate streaming publish OR rate/spacing/slot queue)
    if (!settings.autoPublishEnabled) {
      await updateClip(
        {
          stage: 'EDITING AND RENDERING',
          status: 'rendered_only',
          progress: 100,
        },
        'EDITING AND RENDERING',
        {
          stage: 'EDITING AND RENDERING',
          level: 'info',
          message: `Clip ${clip.index} rendered & validated (auto-publishing is OFF — ready in My Clips).`,
        }
      );
      return;
    }

    const sourceKey = `${sourceVideoId}:${clip.startTime}-${clip.endTime}`;
    const existingPublished = await findDuplicatePublishedClip(uid, clip.clipId, sourceKey);
    if (existingPublished) {
      await updateClip(
        {
          stage: 'PUBLISHED',
          status: 'published',
          progress: 100,
          youtubeVideoId: existingPublished.youtubeVideoId,
          watchUrl: existingPublished.watchUrl,
        },
        'PUBLISHED',
        {
          stage: 'PUBLISHED',
          level: 'info',
          message: `Skipped duplicate upload for Clip ${clip.index} (already published: ${existingPublished.youtubeVideoId}).`,
        }
      );
      return;
    }

    const eligibility = await evaluatePublishEligibility(uid, settings);
    if (!eligibility.eligibleNow) {
      const scheduleId = `sch_${crypto.randomUUID().replace(/-/g, '')}`;
      const scheduledFor = eligibility.nextEligibleIso || new Date(Date.now() + 10 * 60_000).toISOString();

      await upsertServerScheduleItem({
        scheduleId,
        uid,
        clipId: clip.clipId,
        sourceKey,
        autoJobId: jobId,
        title,
        description: fullDescription,
        tags,
        privacyStatus: settings.defaultVisibility,
        scheduledFor,
        timezone: settings.timezone,
        status: 'scheduled',
        updatedAt: new Date().toISOString(),
      });

      await updateClip(
        {
          stage: 'UPLOADING TO YOUTUBE',
          status: 'waiting_schedule',
          progress: 92,
          scheduleId,
          scheduledFor,
        },
        'UPLOADING TO YOUTUBE',
        {
          stage: 'UPLOADING TO YOUTUBE',
          level: 'info',
          message: `Clip ${clip.index} queued in background scheduler (${eligibility.reason || 'scheduled'}).`,
        }
      );
      return;
    }

    await updateClip(
      { stage: 'UPLOADING TO YOUTUBE', progress: 90 },
      'UPLOADING TO YOUTUBE',
      {
        stage: 'UPLOADING TO YOUTUBE',
        level: 'info',
        message: `Uploading Clip ${clip.index}/${totalClips} ("${title}") to YouTube (${settings.defaultVisibility})...`,
      }
    );

    // Resumable upload with safe retry on transient network / 5xx errors
    let uploadResult = null;
    let lastUploadErr: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        uploadResult = await uploadClipToYouTubeResumable({
          uid,
          clipFilePath: outputClipPath,
          thumbnailPath: fs.existsSync(outputThumbPath) ? outputThumbPath : null,
          title,
          description: fullDescription,
          tags,
          privacyStatus: settings.defaultVisibility,
        });
        break;
      } catch (err) {
        lastUploadErr = err;
        await mutateJob(uid, jobId, (job) => {
          const target = job.clips[clipIndex];
          if (target) target.retryCount += 1;
        });

        if (isQuotaYouTubeError(err)) {
          // Preserve queue in background scheduler for safe automatic retry later
          const scheduleId = `sch_${crypto.randomUUID().replace(/-/g, '')}`;
          const retryAt = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString();
          await upsertServerScheduleItem({
            scheduleId,
            uid,
            clipId: clip.clipId,
            sourceKey,
            autoJobId: jobId,
            title,
            description: fullDescription,
            tags,
            privacyStatus: settings.defaultVisibility,
            scheduledFor: retryAt,
            timezone: settings.timezone,
            status: 'scheduled',
            errorMessage: 'YouTube upload quota/rate limit reached; queued for automatic retry.',
            updatedAt: new Date().toISOString(),
          });

          await updateClip(
            {
              stage: 'UPLOADING TO YOUTUBE',
              status: 'waiting_schedule',
              progress: 92,
              scheduleId,
              scheduledFor: retryAt,
              errorMessage: 'YouTube quota limit reached — preserved in retry queue.',
            },
            'UPLOADING TO YOUTUBE',
            {
              stage: 'UPLOADING TO YOUTUBE',
              level: 'warning',
              message: `Clip ${clip.index} hit YouTube quota limit and was safely queued for later retry.`,
            }
          );
          return;
        }

        if (!isTransientYouTubeError(err) || attempt === 3) {
          throw err;
        }
        await sleep(1500 * attempt);
      }
    }

    if (!uploadResult) {
      throw lastUploadErr || new Error('YouTube upload failed.');
    }

    await recordPublishedClip(uid, {
      clipId: clip.clipId,
      sourceKey,
      youtubeVideoId: uploadResult.youtubeVideoId,
      watchUrl: uploadResult.watchUrl,
      publishedAtMs: Date.now(),
    });

    // 6) PUBLISHED!
    await updateClip(
      {
        stage: 'PUBLISHED',
        status: 'published',
        progress: 100,
        youtubeVideoId: uploadResult.youtubeVideoId,
        watchUrl: uploadResult.watchUrl,
        errorMessage: '',
      },
      'PUBLISHED',
      {
        stage: 'PUBLISHED',
        level: 'success',
        message: `Published Clip ${clip.index} immediately: ${uploadResult.watchUrl}`,
      }
    );
  } catch (err) {
    const message = extractReadableGeminiError(err) || (err instanceof Error ? err.message : 'Clip processing failed.');
    await updateClip(
      {
        status: 'failed',
        errorMessage: message,
      },
      undefined,
      {
        stage: clip.stage,
        level: 'error',
        message: `Clip ${clip.index} failed at ${clip.stage}: ${message}`,
      }
    );
  }
}

export async function initializeAutoPipelineEngine(storage: StorageProvider): Promise<void> {
  // Keep auto-pipeline clip statuses synchronized when background scheduler finishes deferred clips
  setScheduleCompletionListener(async (scheduleItem: ServerScheduleItem) => {
    if (!scheduleItem.autoJobId) return;
    await mutateJob(scheduleItem.uid, scheduleItem.autoJobId, (job) => {
      const target = job.clips.find((c) => c.clipId === scheduleItem.clipId);
      if (!target) return;

      if (scheduleItem.status === 'published' && scheduleItem.youtubeVideoId) {
        target.stage = 'PUBLISHED';
        target.status = 'published';
        target.progress = 100;
        target.youtubeVideoId = scheduleItem.youtubeVideoId;
        target.watchUrl = scheduleItem.watchUrl || `https://youtube.com/shorts/${scheduleItem.youtubeVideoId}`;
        target.errorMessage = '';
        appendLog(job, {
          stage: 'PUBLISHED',
          level: 'success',
          clipId: target.clipId,
          message: `Scheduled Clip ${target.index} published to YouTube: ${target.watchUrl}`,
        });
      } else if (scheduleItem.status === 'failed') {
        target.status = 'failed';
        target.retryCount = scheduleItem.retryCount ?? target.retryCount + 1;
        target.errorMessage = scheduleItem.errorMessage || 'Scheduled YouTube publish failed.';
        appendLog(job, {
          stage: 'UPLOADING TO YOUTUBE',
          level: 'error',
          clipId: target.clipId,
          message: target.errorMessage,
        });
      }

      refreshJobCounters(job);
      if (job.clips.length > 0 && job.clips.every((c) => c.status === 'published')) {
        job.status = 'completed';
        job.stage = 'PUBLISHED';
        job.progress = 100;
      }
    });
  });

  // Resume any jobs interrupted by server restart or container redeploy
  if (!fs.existsSync(PIPELINE_DIR)) return;
  const files = await fsp.readdir(PIPELINE_DIR);
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const uid = file.replace(/\.json$/, '');
    if (!isValidId(uid)) continue;
    const userState = await readUserPipelines(uid);
    for (const job of userState.jobs) {
      if (job.status === 'queued' || job.status === 'running') {
        scheduleWorkerExecution(uid, job.jobId, storage);
      }
    }
  }
}
