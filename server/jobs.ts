import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { buildSequentialClipPlan } from './autoPipeline.ts';
import { createMediaToken, isValidId } from './auth.ts';
import {
  detectExistingBurnedInCaptions,
  detectHighlightsFromTranscript,
  extractReadableGeminiError,
  transcribeAudioChunks,
  type TranscriptSegment,
} from './geminiPipeline.ts';
import {
  analyzeVideoFraming,
  detectMediaBoundaryMarkers,
  extractAudioChunksForTranscription,
  extractAudioSegmentForClip,
  extractPreviewThumbnail,
  extractSampleFramesForCaptionCheck,
  generateAssSubtitleFile,
  probeVideoFile,
  renderVerticalClipWithEffects,
  type SubtitleCue,
  type SubtitlePreset,
  type VerticalFramingMode,
} from './media.ts';
import { getAutomationSettings } from './publishGuard.ts';
import { pipelineSemaphore } from './resourceLimiter.ts';
import type { StorageProvider } from './storage.ts';

export type PipelineStage =
  | 'audio_extraction'
  | 'transcription'
  | 'highlight_detection'
  | 'clip_rendering';

export type PipelineStatus = 'queued' | 'running' | 'completed' | 'failed';

export interface GeneratedClipResult {
  clipId: string;
  sourceVideoId: string;
  startTime: number;
  endTime: number;
  duration: number;
  title: string;
  description: string;
  highlightScore: number;
  reason: string;
  filePath: string;
  thumbnailPath: string;
  mediaToken: string;
  transcriptSnippet?: string;
  framingMode?: VerticalFramingMode;
  hasExistingCaptions?: boolean;
}

export interface HighlightJobSnapshot {
  jobId: string;
  uid: string;
  sourceVideoId: string;
  stage: PipelineStage;
  status: PipelineStatus;
  progress: number;
  errorMessage?: string;
  transcriptSegments: TranscriptSegment[];
  clips: GeneratedClipResult[];
  createdAt: number;
  updatedAt: number;
}

const jobStore = new Map<string, HighlightJobSnapshot>();
const activeVideoJobMap = new Map<string, string>();

export function getHighlightJobSnapshot(jobId: string, uid: string): HighlightJobSnapshot | null {
  const job = jobStore.get(jobId);
  if (!job || job.uid !== uid) return null;
  return job;
}

export function startHighlightPipelineJob(
  uid: string,
  videoId: string,
  storage: StorageProvider,
  options?: { maxClips?: number; regenerate?: boolean; subtitleStyle?: SubtitlePreset }
): HighlightJobSnapshot {
  if (!isValidId(uid) || !isValidId(videoId)) {
    throw new Error('Invalid uid or videoId.');
  }

  const key = `${uid}:${videoId}`;
  const existingId = activeVideoJobMap.get(key);
  if (existingId && !options?.regenerate) {
    const existing = jobStore.get(existingId);
    if (existing && (existing.status === 'queued' || existing.status === 'running')) {
      return existing;
    }
  }

  const jobId = `job_${crypto.randomUUID().replace(/-/g, '')}`;
  const now = Date.now();
  const snapshot: HighlightJobSnapshot = {
    jobId,
    uid,
    sourceVideoId: videoId,
    stage: 'audio_extraction',
    status: 'running',
    progress: 10,
    transcriptSegments: [],
    clips: [],
    createdAt: now,
    updatedAt: now,
  };

  jobStore.set(jobId, snapshot);
  activeVideoJobMap.set(key, jobId);

  void pipelineSemaphore
    .run(() =>
      executeHighlightJob(
        snapshot,
        storage,
        options?.maxClips ?? 5,
        options?.subtitleStyle ?? 'clean'
      )
    )
    .finally(() => {
      if (activeVideoJobMap.get(key) === jobId) {
        activeVideoJobMap.delete(key);
      }
    });

  return snapshot;
}

export function sliceRelativeSubtitleCues(
  segments: TranscriptSegment[],
  clipStart: number,
  clipEnd: number
): SubtitleCue[] {
  const cues: SubtitleCue[] = [];
  for (const seg of segments) {
    if (seg.endTime <= clipStart || seg.startTime >= clipEnd) continue;
    const relStart = Math.max(0, seg.startTime - clipStart);
    const relEnd = Math.min(clipEnd - clipStart, seg.endTime - clipStart);
    if (relEnd - relStart >= 0.3 && seg.text.trim()) {
      cues.push({
        startTime: Math.round(relStart * 10) / 10,
        endTime: Math.round(relEnd * 10) / 10,
        text: seg.text.trim(),
      });
    }
  }
  return cues;
}

async function executeHighlightJob(
  job: HighlightJobSnapshot,
  storage: StorageProvider,
  maxClips: number,
  subtitleStyle: SubtitlePreset
): Promise<void> {
  let audioDir = '';

  const update = (patch: Partial<HighlightJobSnapshot>) => {
    Object.assign(job, patch, { updatedAt: Date.now() });
  };

  try {
    const videoPath = await storage.findUserVideoFile(job.uid, job.sourceVideoId);
    if (!videoPath) {
      throw new Error('Source video file not found on server storage.');
    }

    const probe = await probeVideoFile(videoPath);
    const settings = await getAutomationSettings(job.uid);
    const isSequential = settings.splitMode !== 'ai_highlights';

    if (!isSequential && !probe.hasAudio) {
      throw new Error('Source video does not contain an audio stream for speech transcription.');
    }
    if (probe.duration < 3) {
      throw new Error('Source video is shorter than 3 seconds and cannot be segmented into clips.');
    }

    let hasExistingCaptions = Boolean(probe.hasEmbeddedSubtitles);
    let segments: TranscriptSegment[] = [];
    let highlights: Array<{
      startTime: number;
      endTime: number;
      duration: number;
      title: string;
      description: string;
      highlightScore: number;
      reason: string;
    }> = [];

    if (isSequential) {
      if (!hasExistingCaptions && settings.autoSubtitlesEnabled !== false) {
        audioDir = await storage.getTempAudioDir(job.uid, job.sourceVideoId);
        const sampleFrames = await extractSampleFramesForCaptionCheck(videoPath, audioDir, probe.duration);
        if (sampleFrames.length > 0) {
          const captionCheck = await detectExistingBurnedInCaptions(sampleFrames).catch(() => ({
            hasExistingCaptions: false,
            confidence: 0,
            reason: '',
          }));
          hasExistingCaptions = captionCheck.hasExistingCaptions;
        }
      }

      highlights = buildSequentialClipPlan({
        durationSeconds: probe.duration,
        intervalSeconds: settings.sequentialClipSeconds,
        maxClips: settings.splitUntilEnd ? 240 : maxClips,
        splitUntilEnd: settings.splitUntilEnd,
        sourceVideoName: job.sourceVideoId,
      });

      update({ stage: 'clip_rendering', progress: 30 });
    } else {
      update({ stage: 'audio_extraction', progress: 20 });
      audioDir = await storage.getTempAudioDir(job.uid, job.sourceVideoId);
      const [audioChunks, markers, sampleFrames] = await Promise.all([
        extractAudioChunksForTranscription(videoPath, audioDir, probe.duration),
        detectMediaBoundaryMarkers(videoPath),
        probe.hasEmbeddedSubtitles
          ? Promise.resolve([] as string[])
          : extractSampleFramesForCaptionCheck(videoPath, audioDir, probe.duration),
      ]);

      if (!hasExistingCaptions && sampleFrames.length > 0) {
        const captionCheck = await detectExistingBurnedInCaptions(sampleFrames).catch(() => ({
          hasExistingCaptions: false,
          confidence: 0,
          reason: '',
        }));
        hasExistingCaptions = captionCheck.hasExistingCaptions;
      }

      update({ stage: 'transcription', progress: 45 });
      segments = await transcribeAudioChunks(audioChunks);
      update({ transcriptSegments: segments, progress: 65 });

      if (audioDir) {
        await fsp.rm(audioDir, { recursive: true, force: true }).catch(() => undefined);
        audioDir = '';
      }

      update({ stage: 'highlight_detection', progress: 72 });
      highlights = await detectHighlightsFromTranscript({
        segments,
        videoDuration: probe.duration,
        markers,
        maxClips,
      });

      update({ stage: 'clip_rendering', progress: 80 });
    }

    const renderedClips: GeneratedClipResult[] = [];
    for (let i = 0; i < highlights.length; i += 1) {
      const h = highlights[i];
      const clipId = `clip_${crypto.randomUUID().replace(/-/g, '')}`;
      const outputClipPath = storage.getClipOutputPath(job.uid, clipId);
      const outputAssPath = storage.getClipSubtitlePath(job.uid, clipId);
      const outputThumbPath = storage.getClipThumbnailPath(job.uid, clipId);

      const framingPlan = await analyzeVideoFraming(
        videoPath,
        probe.width,
        probe.height,
        h.startTime,
        h.duration
      );

      let clipCues = sliceRelativeSubtitleCues(segments, h.startTime, h.endTime);
      if (
        isSequential &&
        !hasExistingCaptions &&
        probe.hasAudio &&
        settings.autoSubtitlesEnabled !== false &&
        clipCues.length === 0
      ) {
        const clipAudioPath = `${storage.tempRoot}/${clipId}_sub.mp3`;
        try {
          await fsp.mkdir(storage.tempRoot, { recursive: true });
          const audioChunk = await extractAudioSegmentForClip(
            videoPath,
            clipAudioPath,
            h.startTime,
            h.duration
          );
          const segs = await transcribeAudioChunks([audioChunk]);
          clipCues = sliceRelativeSubtitleCues(segs, h.startTime, h.endTime);
        } catch {
          // Proceed without subtitles on silent or transient error
        } finally {
          await fsp.rm(clipAudioPath, { force: true }).catch(() => undefined);
        }
      }

      let assPathToBurn: string | null = null;
      if (!hasExistingCaptions && settings.autoSubtitlesEnabled !== false && clipCues.length > 0) {
        await generateAssSubtitleFile(outputAssPath, clipCues, subtitleStyle);
        assPathToBurn = outputAssPath;
      }

      await renderVerticalClipWithEffects({
        sourceVideoPath: videoPath,
        outputClipPath,
        startTime: h.startTime,
        duration: h.duration,
        hasAudio: probe.hasAudio,
        framingMode: framingPlan.framingMode,
        cropXNormalized: framingPlan.cropXNormalized,
        subtitleAssPath: assPathToBurn,
      });

      await extractPreviewThumbnail(outputClipPath, outputThumbPath, h.duration).catch(() => undefined);
      await storage.syncClipArtifactsToRemote(job.uid, clipId);

      renderedClips.push({
        clipId,
        sourceVideoId: job.sourceVideoId,
        startTime: h.startTime,
        endTime: h.endTime,
        duration: h.duration,
        title: h.title,
        description: h.description,
        highlightScore: h.highlightScore,
        reason: h.reason,
        filePath: `/processed/${job.uid}/${clipId}.mp4`,
        thumbnailPath: `/thumbnails/${job.uid}/${clipId}.jpg`,
        mediaToken: createMediaToken(job.uid, clipId, 7200),
        transcriptSnippet: clipCues.map((c) => c.text).join(' ').slice(0, 800),
        framingMode: framingPlan.framingMode,
        hasExistingCaptions,
      });

      const basePct = isSequential ? 30 : 80;
      const pct = basePct + Math.round(((i + 1) / Math.max(1, highlights.length)) * (99 - basePct));
      update({ progress: Math.min(99, pct), clips: [...renderedClips] });
    }

    update({
      status: 'completed',
      progress: 100,
      clips: renderedClips,
    });
  } catch (err) {
    const message = extractReadableGeminiError(err) || 'Highlight pipeline failed.';
    update({
      status: 'failed',
      errorMessage: message,
    });
  } finally {
    if (audioDir) {
      await fsp.rm(audioDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
