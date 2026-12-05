import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createMediaToken, isValidId } from './auth.ts';
import {
  detectExistingBurnedInCaptions,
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
  extractAudioSegmentForClip,
  extractFrameAtTimestamp,
  extractPreviewThumbnail,
  extractSampleFramesForCaptionCheck,
  generateAssSubtitleFile,
  isLandscapeWidescreen,
  probeVideoFile,
  renderVerticalClipWithEffects,
  validateRenderedClipFile,
  type MediaBoundaryMarkers,
  type VideoProbeMetadata,
} from './media.ts';
import { DATA_PATHS } from './paths.ts';
import {
  evaluatePublishEligibility,
  findDuplicatePublishedClip,
  findFirstAvailableMusicTrack,
  getAutomationSettings,
  recordPublishedClip,
  type ServerAutomationSettings,
  type SplitMode,
} from './publishGuard.ts';
import { pipelineSemaphore, shouldAutoCleanupSourceAfterPublish } from './resourceLimiter.ts';
import {
  setScheduleCompletionListener,
  upsertServerScheduleItem,
  type ServerScheduleItem,
} from './scheduler.ts';
import type { StorageProvider } from './storage.ts';
import { uploadClipToYouTubeResumable } from './youtubeApi.ts';
import { isYouTubeChannelConnected } from './youtubeOAuth.ts';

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
  splitMode?: SplitMode;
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
  hasExistingCaptions?: boolean;
  captionCheckReason?: string;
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

interface VideoAnalysisCache {
  videoId: string;
  probe: VideoProbeMetadata;
  markers: MediaBoundaryMarkers;
  segments: TranscriptSegment[];
  hasExistingCaptions?: boolean;
  captionCheckReason?: string;
  cachedAt: number;
}

const activeWorkers = new Set<string>();
const writeLocks = new Map<string, Promise<void>>();

function getUserPipelineFile(uid: string): string {
  if (!isValidId(uid)) {
    throw new Error('Invalid uid.');
  }
  const root = DATA_PATHS.pipelineDir;
  const resolved = path.resolve(root, `${uid}.json`);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  return resolved;
}

function getAnalysisCacheFile(uid: string, videoId: string): string {
  if (!isValidId(uid) || !isValidId(videoId)) {
    throw new Error('Invalid identifier.');
  }
  const root = DATA_PATHS.cacheDir;
  const resolved = path.resolve(root, `${uid}_${videoId}.json`);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  return resolved;
}

async function readAnalysisCache(uid: string, videoId: string): Promise<VideoAnalysisCache | null> {
  const filePath = getAnalysisCacheFile(uid, videoId);
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as VideoAnalysisCache;
    if (parsed && Array.isArray(parsed.segments) && parsed.probe && parsed.markers) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

async function writeAnalysisCache(uid: string, cache: VideoAnalysisCache): Promise<void> {
  await fsp.mkdir(DATA_PATHS.cacheDir, { recursive: true });
  const filePath = getAnalysisCacheFile(uid, cache.videoId);
  const tmpPath = `${filePath}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(cache), 'utf8');
  await fsp.rename(tmpPath, filePath);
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
  await fsp.mkdir(DATA_PATHS.pipelineDir, { recursive: true });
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
  if (job.logs.length > 200) {
    job.logs = job.logs.slice(0, 200);
  }
}

function formatWindowClock(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad2(mins)}:${pad2(secs)}`;
  }
  return `${pad2(mins)}:${pad2(secs)}`;
}

export interface PlannedClipSegment {
  startTime: number;
  endTime: number;
  duration: number;
  title: string;
  description: string;
  highlightScore: number;
  reason: string;
}

export function buildSequentialClipPlan(input: {
  durationSeconds: number;
  intervalSeconds: number;
  maxClips: number;
  splitUntilEnd: boolean;
  sourceVideoName: string;
}): PlannedClipSegment[] {
  const step = Math.min(60, Math.max(15, Math.round(input.intervalSeconds || 60)));
  const totalDuration = Math.max(0, Number(input.durationSeconds) || 0);
  const hardLimit = input.splitUntilEnd
    ? 240
    : Math.min(240, Math.max(1, Math.round(input.maxClips || 60)));

  const cleanName =
    input.sourceVideoName
      .replace(/\.[^/.]+$/, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || 'Video Clip';

  const planned: PlannedClipSegment[] = [];
  let cursor = 0;
  let index = 1;

  while (cursor < totalDuration && planned.length < hardLimit) {
    const endRaw = Math.min(totalDuration, cursor + step);
    const duration = Math.round((endRaw - cursor) * 10) / 10;
    if (duration < 3) {
      break;
    }

    const startRounded = Math.round(cursor * 10) / 10;
    const endRounded = Math.round(endRaw * 10) / 10;
    const windowLabel = `${formatWindowClock(startRounded)}-${formatWindowClock(endRounded)}`;
    const baseTitle = `Part ${index} · ${cleanName}`.slice(0, 95);

    planned.push({
      startTime: startRounded,
      endTime: endRounded,
      duration,
      title: baseTitle,
      description: `Part ${index} (${windowLabel}) from ${cleanName}.`,
      highlightScore: 100,
      reason: `Sequential ${step}s clip (${windowLabel})`,
    });

    cursor += step;
    index += 1;
  }

  return planned;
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
  await fsp.rm(getAnalysisCacheFile(uid, videoId), { force: true }).catch(() => undefined);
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

  const settings = await getAutomationSettings(input.uid).catch(() => null);
  const splitMode: SplitMode = settings?.splitMode === 'ai_highlights' ? 'ai_highlights' : 'sequential';

  const jobId = `auto_${crypto.randomUUID().replace(/-/g, '')}`;
  const now = Date.now();

  const initialJob: AutoPipelineJob = {
    jobId,
    uid: input.uid,
    sourceVideoId: input.sourceVideoId,
    sourceVideoName: input.sourceVideoName,
    splitMode,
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
        message: `Uploaded "${input.sourceVideoName}" to persistent storage and queued automatic pipeline (${splitMode === 'sequential' ? `${settings?.sequentialClipSeconds ?? 60}s sequential split` : 'AI highlights'}).`,
      },
    ],
    createdAt: now,
    updatedAt: now,
  };

  const result = await withUserLock(input.uid, async () => {
    const state = await readUserPipelines(input.uid);
    const activeExisting = state.jobs.find(
      (j) =>
        j.sourceVideoId === input.sourceVideoId &&
        (j.status === 'queued' || j.status === 'running')
    );
    if (activeExisting) {
      return { job: activeExisting, alreadyActive: true };
    }
    state.jobs.unshift(initialJob);
    if (state.jobs.length > 40) {
      state.jobs = state.jobs.slice(0, 40);
    }
    await writeUserPipelines(state);
    return { job: initialJob, alreadyActive: false };
  });

  if (!result.alreadyActive) {
    scheduleWorkerExecution(result.job.uid, result.job.jobId, input.storage);
  }
  return result.job;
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

  void pipelineSemaphore
    .run(() => executeAutoPipelineJob(uid, jobId, storage))
    .finally(() => {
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
    if (settings.autoPublishEnabled) {
      const youtubeReady = await isYouTubeChannelConnected(uid);
      if (!youtubeReady) {
        await mutateJob(uid, jobId, (job) => {
          appendLog(job, {
            stage: job.stage,
            level: 'warning',
            message:
              'Auto-publishing is ON, but no YouTube channel is connected yet. Clips will still split, edit, and render into My Clips; connect YouTube Manager and click Retry to publish.',
          });
        });
      }
    }
    const videoPath = await storage.findUserVideoFile(uid, initial.sourceVideoId);
    if (!videoPath) {
      throw new Error('Source video file not found on server storage.');
    }

    const isSequential = settings.splitMode !== 'ai_highlights';
    const cachedAnalysis = await readAnalysisCache(uid, initial.sourceVideoId);

    let probe: VideoProbeMetadata;
    let markers: MediaBoundaryMarkers = { silenceEnds: [], sceneChanges: [] };
    let segments: TranscriptSegment[] = initial.transcriptSegments || [];
    let hasExistingCaptions = Boolean(initial.hasExistingCaptions);
    let captionCheckReason = initial.captionCheckReason || '';
    let thumbnailRelPath = initial.thumbnailPath || '';

    if (isSequential) {
      await mutateJob(uid, jobId, (job) => {
        job.status = 'running';
        job.splitMode = 'sequential';
        job.stage = 'ANALYZING VIDEO';
        job.progress = 12;
        appendLog(job, {
          stage: 'ANALYZING VIDEO',
          level: 'info',
          message: `Sequential split mode active (${settings.sequentialClipSeconds}s intervals until end) — skipping highlight search.`,
        });
      });

      probe = cachedAnalysis?.probe || (await probeVideoFile(videoPath));
      if (probe.duration < 3) {
        throw new Error('Source video must be at least 3 seconds long.');
      }

      if (!thumbnailRelPath) {
        const thumbPath = storage.getThumbnailPath(uid, initial.sourceVideoId);
        try {
          await extractPreviewThumbnail(videoPath, thumbPath, probe.duration);
          await storage.syncThumbnailToRemote(uid, initial.sourceVideoId);
          thumbnailRelPath = `/thumbnails/${uid}/${initial.sourceVideoId}.jpg`;
        } catch {
          // Optional thumbnail fallback
        }
      }

      if (settings.autoSubtitlesEnabled === false) {
        hasExistingCaptions = false;
        captionCheckReason = 'Auto subtitles disabled in settings.';
      } else if (typeof cachedAnalysis?.hasExistingCaptions === 'boolean') {
        hasExistingCaptions = cachedAnalysis.hasExistingCaptions;
        captionCheckReason = cachedAnalysis.captionCheckReason || '';
      } else if (probe.hasEmbeddedSubtitles) {
        hasExistingCaptions = true;
        captionCheckReason = 'Embedded subtitle track detected in video container.';
      } else {
        audioDir = await storage.getTempAudioDir(uid, initial.sourceVideoId);
        const sampleFrames = await extractSampleFramesForCaptionCheck(videoPath, audioDir, probe.duration);
        if (sampleFrames.length > 0) {
          const captionCheck = await detectExistingBurnedInCaptions(sampleFrames).catch(() => ({
            hasExistingCaptions: false,
            confidence: 0,
            reason: '',
          }));
          hasExistingCaptions = captionCheck.hasExistingCaptions;
          captionCheckReason = captionCheck.reason;
        }
        await fsp.rm(audioDir, { recursive: true, force: true }).catch(() => undefined);
        audioDir = '';
      }

      await writeAnalysisCache(uid, {
        videoId: initial.sourceVideoId,
        probe,
        markers: cachedAnalysis?.markers || markers,
        segments: cachedAnalysis?.segments || segments,
        hasExistingCaptions,
        captionCheckReason,
        cachedAt: Date.now(),
      }).catch(() => undefined);

      await mutateJob(uid, jobId, (job) => {
        job.durationSeconds = probe.duration;
        job.width = probe.width;
        job.height = probe.height;
        job.fps = probe.fps;
        job.codec = probe.codec;
        job.hasExistingCaptions = hasExistingCaptions;
        job.captionCheckReason = captionCheckReason;
        if (thumbnailRelPath) job.thumbnailPath = thumbnailRelPath;
        job.progress = 18;
        if (isLandscapeWidescreen(probe.width, probe.height)) {
          appendLog(job, {
            stage: 'ANALYZING VIDEO',
            level: 'info',
            message: `16:9 / widescreen source (${probe.width}×${probe.height}) detected — preserving full horizontal frame without zoom.`,
          });
        }
        if (hasExistingCaptions) {
          appendLog(job, {
            stage: 'ANALYZING VIDEO',
            level: 'info',
            message: `Existing captions detected (${captionCheckReason || 'on-screen subtitles'}) — skipping duplicate caption burn-in.`,
          });
        }
      });

      const latestJob = (await getAutoPipelineJob(uid, jobId))!;
      if (latestJob.clips.length === 0) {
        const planned = buildSequentialClipPlan({
          durationSeconds: probe.duration,
          intervalSeconds: settings.sequentialClipSeconds,
          maxClips: settings.maxClipsPerVideo,
          splitUntilEnd: settings.splitUntilEnd,
          sourceVideoName: initial.sourceVideoName,
        });

        await mutateJob(uid, jobId, (job) => {
          job.stage = 'GENERATING CLIPS';
          job.clips = planned.map((p, idx) => ({
            clipId: `clip_${crypto.randomUUID().replace(/-/g, '')}`,
            index: idx + 1,
            stage: 'GENERATING CLIPS',
            status: 'queued',
            progress: 0,
            startTime: p.startTime,
            endTime: p.endTime,
            duration: p.duration,
            highlightScore: p.highlightScore,
            reason: p.reason,
            title: p.title,
            description: p.description,
            hashtags: ['#Shorts'],
            keywords: [],
            retryCount: 0,
            updatedAt: Date.now(),
          }));
          refreshJobCounters(job);
          job.progress = 20;
          appendLog(job, {
            stage: 'GENERATING CLIPS',
            level: 'success',
            message: `Prepared ${job.clips.length} sequential clip(s) (${settings.sequentialClipSeconds}s intervals: 0–${settings.sequentialClipSeconds}s...) — starting clip editing & back-to-back YouTube publishing.`,
          });
        });
      }
    } else if (cachedAnalysis && cachedAnalysis.segments.length > 0) {
      probe = cachedAnalysis.probe;
      markers = cachedAnalysis.markers;
      segments = cachedAnalysis.segments;
      if (typeof cachedAnalysis.hasExistingCaptions === 'boolean') {
        hasExistingCaptions = cachedAnalysis.hasExistingCaptions;
        captionCheckReason = cachedAnalysis.captionCheckReason || '';
      } else if (probe.hasEmbeddedSubtitles) {
        hasExistingCaptions = true;
        captionCheckReason = 'Embedded subtitle track detected in video container.';
      } else {
        audioDir = await storage.getTempAudioDir(uid, initial.sourceVideoId);
        const sampleFrames = await extractSampleFramesForCaptionCheck(videoPath, audioDir, probe.duration);
        const captionCheck = await detectExistingBurnedInCaptions(sampleFrames).catch(() => ({
          hasExistingCaptions: false,
          confidence: 0,
          reason: '',
        }));
        hasExistingCaptions = captionCheck.hasExistingCaptions;
        captionCheckReason = captionCheck.reason;
        await fsp.rm(audioDir, { recursive: true, force: true }).catch(() => undefined);
        audioDir = '';
        await writeAnalysisCache(uid, {
          ...cachedAnalysis,
          hasExistingCaptions,
          captionCheckReason,
        }).catch(() => undefined);
      }

      await mutateJob(uid, jobId, (job) => {
        job.status = 'running';
        job.splitMode = 'ai_highlights';
        job.stage = 'FINDING HIGHLIGHTS';
        job.durationSeconds = probe.duration;
        job.width = probe.width;
        job.height = probe.height;
        job.fps = probe.fps;
        job.codec = probe.codec;
        job.hasExistingCaptions = hasExistingCaptions;
        job.captionCheckReason = captionCheckReason;
        job.transcriptSegments = segments;
        job.progress = 46;
        appendLog(job, {
          stage: 'ANALYZING VIDEO',
          level: 'info',
          message: `Reused cached FFprobe + speech transcript (${segments.length} segments) to minimize CPU and AI calls.`,
        });
        if (isLandscapeWidescreen(probe.width, probe.height)) {
          appendLog(job, {
            stage: 'ANALYZING VIDEO',
            level: 'info',
            message: `16:9 / widescreen source (${probe.width}×${probe.height}) detected — preserving full horizontal frame without zoom.`,
          });
        }
        if (hasExistingCaptions) {
          appendLog(job, {
            stage: 'ANALYZING VIDEO',
            level: 'info',
            message: `Existing captions detected (${captionCheckReason || 'on-screen subtitles'}) — skipping duplicate caption burn-in.`,
          });
        }
      });
    } else {
      // STAGE: ANALYZING VIDEO (AI Highlights mode)
      await mutateJob(uid, jobId, (job) => {
        job.status = 'running';
        job.splitMode = 'ai_highlights';
        job.stage = 'ANALYZING VIDEO';
        job.progress = 12;
        appendLog(job, {
          stage: 'ANALYZING VIDEO',
          level: 'info',
          message: 'Running FFprobe inspection, preview extraction, caption check, and audio/scene boundary analysis.',
        });
      });

      probe = await probeVideoFile(videoPath);
      if (!probe.hasAudio) {
        throw new Error('Source video contains no audio stream for speech transcription.');
      }
      if (probe.duration < 5) {
        throw new Error('Source video must be at least 5 seconds long.');
      }

      const thumbPath = storage.getThumbnailPath(uid, initial.sourceVideoId);
      try {
        await extractPreviewThumbnail(videoPath, thumbPath, probe.duration);
        await storage.syncThumbnailToRemote(uid, initial.sourceVideoId);
        thumbnailRelPath = `/thumbnails/${uid}/${initial.sourceVideoId}.jpg`;
      } catch {
        // Optional thumbnail fallback
      }

      audioDir = await storage.getTempAudioDir(uid, initial.sourceVideoId);
      const [audioChunks, detectedMarkers, sampleFrames] = await Promise.all([
        extractAudioChunksForTranscription(videoPath, audioDir, probe.duration),
        detectMediaBoundaryMarkers(videoPath),
        probe.hasEmbeddedSubtitles
          ? Promise.resolve([] as string[])
          : extractSampleFramesForCaptionCheck(videoPath, audioDir, probe.duration),
      ]);
      markers = detectedMarkers;

      if (probe.hasEmbeddedSubtitles) {
        hasExistingCaptions = true;
        captionCheckReason = 'Embedded subtitle stream detected in video container.';
      } else if (sampleFrames.length > 0) {
        const captionCheck = await detectExistingBurnedInCaptions(sampleFrames).catch(() => ({
          hasExistingCaptions: false,
          confidence: 0,
          reason: '',
        }));
        hasExistingCaptions = captionCheck.hasExistingCaptions;
        captionCheckReason = captionCheck.reason;
      }

      await mutateJob(uid, jobId, (job) => {
        job.durationSeconds = probe.duration;
        job.width = probe.width;
        job.height = probe.height;
        job.fps = probe.fps;
        job.codec = probe.codec;
        job.hasExistingCaptions = hasExistingCaptions;
        job.captionCheckReason = captionCheckReason;
        job.thumbnailPath = thumbnailRelPath;
        job.progress = 24;
        if (isLandscapeWidescreen(probe.width, probe.height)) {
          appendLog(job, {
            stage: 'ANALYZING VIDEO',
            level: 'info',
            message: `16:9 / widescreen source (${probe.width}×${probe.height}) detected — preserving full horizontal frame without zoom.`,
          });
        }
        if (hasExistingCaptions) {
          appendLog(job, {
            stage: 'ANALYZING VIDEO',
            level: 'info',
            message: `Existing captions detected (${captionCheckReason || 'on-screen subtitles'}) — skipping duplicate caption burn-in.`,
          });
        }
      });

      const latestJob = (await getAutoPipelineJob(uid, jobId))!;
      segments = latestJob.transcriptSegments || [];

      if (segments.length === 0) {
        await mutateJob(uid, jobId, (job) => {
          job.stage = 'TRANSCRIBING';
          job.progress = 32;
          appendLog(job, {
            stage: 'TRANSCRIBING',
            level: 'info',
            message: `Transcribing ${audioChunks.length} audio segment(s) with single-pass timestamp alignment.`,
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

      if (segments.length > 0) {
        await writeAnalysisCache(uid, {
          videoId: initial.sourceVideoId,
          probe,
          markers,
          segments,
          hasExistingCaptions,
          captionCheckReason,
          cachedAt: Date.now(),
        }).catch(() => undefined);
      }

      if (audioDir) {
        await fsp.rm(audioDir, { recursive: true, force: true }).catch(() => undefined);
        audioDir = '';
      }
    }

    const latestJob = (await getAutoPipelineJob(uid, jobId))!;
    if (!isSequential && latestJob.clips.length === 0) {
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

    const musicPath = settings.backgroundMusicEnabled
      ? await findFirstAvailableMusicTrack(uid, settings.defaultMusicTrackId, storage)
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
        hasExistingCaptions,
        isSequential,
        segments,
        musicPath,
        settings,
        storage,
      });
    }

    let allClipsPublished = false;
    await mutateJob(uid, jobId, (job) => {
      refreshJobCounters(job);
      const anyFailed = job.clips.some((c) => c.status === 'failed');
      allClipsPublished = job.clips.length > 0 && job.clips.every((c) => c.status === 'published');
      const anyPublished = job.clips.some((c) => c.status === 'published');
      const anyWaiting = job.clips.some((c) => c.status === 'waiting_schedule');

      if (anyFailed && !anyPublished && job.clipsGeneratedCount === 0) {
        job.status = 'failed';
      } else if (anyFailed) {
        job.status = 'partial';
      } else {
        job.status = 'completed';
      }

      if (allClipsPublished) {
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

    // Optional post-publish source cleanup ONLY when all clips succeeded and flag is enabled
    if (allClipsPublished && shouldAutoCleanupSourceAfterPublish()) {
      await storage.deleteVideoArtifacts(uid, initial.sourceVideoId).catch(() => undefined);
      await fsp.rm(getAnalysisCacheFile(uid, initial.sourceVideoId), { force: true }).catch(() => undefined);
    }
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
  hasExistingCaptions: boolean;
  isSequential: boolean;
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
    hasExistingCaptions,
    isSequential,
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
      const basePct = isSequential ? 20 : 58;
      const spanPct = 99 - basePct;
      const doneFraction = (clipIndex + (patch.progress ?? target.progress) / 100) / Math.max(1, totalClips);
      job.progress = Math.min(99, Math.round(basePct + doneFraction * spanPct));
      if (log) appendLog(job, { ...log, clipId: target.clipId });
    });
  };

  let tempRenderPath = '';
  let tempClipAudioPath = '';
  let effectiveTranscriptSnippet = clip.transcriptSnippet || '';
  try {
    const outputClipPath = storage.getClipOutputPath(uid, clip.clipId);
    const outputAssPath = storage.getClipSubtitlePath(uid, clip.clipId);
    const outputThumbPath = storage.getClipThumbnailPath(uid, clip.clipId);

    const existingClipPath = clip.filePath ? await storage.findUserClipFile(uid, clip.clipId) : null;

    if (!existingClipPath) {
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

      let cues = sliceRelativeSubtitleCues(segments, clip.startTime, clip.endTime);

      if (
        isSequential &&
        !hasExistingCaptions &&
        hasAudio &&
        settings.autoSubtitlesEnabled !== false &&
        cues.length === 0
      ) {
        await updateClip(
          { stage: 'ADDING SUBTITLES', progress: 28 },
          'ADDING SUBTITLES'
        );
        try {
          await fsp.mkdir(storage.tempRoot, { recursive: true });
          tempClipAudioPath = path.join(storage.tempRoot, `${clip.clipId}_sub.mp3`);
          const audioChunk = await extractAudioSegmentForClip(
            videoPath,
            tempClipAudioPath,
            clip.startTime,
            clip.duration
          );
          const clipSegs = await transcribeAudioChunks([audioChunk]);
          cues = sliceRelativeSubtitleCues(clipSegs, clip.startTime, clip.endTime);
        } catch (subErr) {
          await mutateJob(uid, jobId, (job) => {
            appendLog(job, {
              stage: 'ADDING SUBTITLES',
              level: 'warning',
              clipId: clip.clipId,
              message: `Clip ${clip.index}: proceeding without subtitles (${extractReadableGeminiError(subErr)}).`,
            });
          });
        } finally {
          if (tempClipAudioPath) {
            await fsp.rm(tempClipAudioPath, { force: true }).catch(() => undefined);
            tempClipAudioPath = '';
          }
        }
      }

      effectiveTranscriptSnippet = cues.map((c) => c.text).join(' ').slice(0, 900);
      let assPathToBurn: string | null = null;
      if (!hasExistingCaptions && settings.autoSubtitlesEnabled !== false) {
        await updateClip(
          { stage: 'ADDING SUBTITLES', progress: 35 },
          'ADDING SUBTITLES'
        );
        if (cues.length > 0) {
          await generateAssSubtitleFile(outputAssPath, cues, settings.defaultSubtitleStyle);
          assPathToBurn = outputAssPath;
        }
      } else {
        await updateClip(
          { stage: 'GENERATING CLIPS', progress: 35 },
          undefined,
          {
            stage: 'GENERATING CLIPS',
            level: 'info',
            message: hasExistingCaptions
              ? `Clip ${clip.index}: skipped burning duplicate subtitles (source already contains captions).`
              : `Clip ${clip.index}: skipped subtitle burn-in (auto subtitles OFF).`,
          }
        );
      }

      await updateClip(
        { stage: 'EDITING AND RENDERING', progress: 55, transcriptSnippet: effectiveTranscriptSnippet },
        'EDITING AND RENDERING'
      );

      tempRenderPath = `${outputClipPath}.auto.mp4`;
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
      tempRenderPath = '';

      const thumbTime = Math.min(2.5, Math.max(0.4, clip.duration * 0.22));
      await extractFrameAtTimestamp(outputClipPath, outputThumbPath, thumbTime).catch(() => undefined);
      await storage.syncClipArtifactsToRemote(uid, clip.clipId);

      await updateClip({
        progress: 70,
        filePath: `/processed/${uid}/${clip.clipId}.mp4`,
        thumbnailPath: `/thumbnails/${uid}/${clip.clipId}.jpg`,
        mediaToken: createMediaToken(uid, clip.clipId, 7200),
        transcriptSnippet: effectiveTranscriptSnippet,
      });
    }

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
          transcriptSnippet: effectiveTranscriptSnippet || clip.transcriptSnippet,
        });
        title = meta.title;
        description = meta.description;
        hashtags = meta.hashtags;
        keywords = meta.keywords;
      } catch (metaErr) {
        await mutateJob(uid, jobId, (job) => {
          appendLog(job, {
            stage: 'GENERATING METADATA',
            level: 'warning',
            clipId: clip.clipId,
            message: `Using sequential title fallback for Clip ${clip.index}: ${extractReadableGeminiError(metaErr)}`,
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
  } finally {
    if (tempRenderPath) {
      await fsp.rm(tempRenderPath, { force: true }).catch(() => undefined);
    }
    if (tempClipAudioPath) {
      await fsp.rm(tempClipAudioPath, { force: true }).catch(() => undefined);
    }
  }
}

export async function initializeAutoPipelineEngine(storage: StorageProvider): Promise<void> {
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

  if (!fs.existsSync(DATA_PATHS.pipelineDir)) return;
  const files = await fsp.readdir(DATA_PATHS.pipelineDir);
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
