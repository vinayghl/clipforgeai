import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { useAuth } from './useAuth';
import {
  captureClipThumbnail,
  deleteServerClip,
  deleteServerMusicTrack,
  deleteServerSchedule,
  deleteServerVideo,
  fetchAutomationJobs,
  fetchAutomationSettings,
  fetchHighlightJob,
  fetchServerHealth,
  fetchServerSchedules,
  generateClipYouTubeMetadata,
  inspectUploadedVideo,
  processVideoHighlights,
  publishClipToYouTube,
  renderClipWithEffects,
  retryAutomationPipelineJob,
  setServerScheduleStatus,
  signClipMediaAccess,
  signMediaAccess,
  signMediaAccessBatch,
  signMusicMediaAccess,
  startAutomationPipelineForVideo,
  updateAutomationSettings,
  updateServerScheduleSettings,
  uploadMusicTrackFile,
  uploadVideoWithProgress,
  upsertServerSchedule,
  type GeneratedYouTubeMetadata,
  type PublishYouTubeResponse,
  type RenderClipRequest,
  type ServerHealthResponse,
  type ServerScheduleState,
  type TranscriptSegment,
  type UploadTaskHandle,
} from '../services/apiClient';
import {
  createClipAssetRecord,
  createClipRecord,
  createMusicTrackRecord,
  createProcessingJobRecord,
  createPublishingLog,
  createScheduleRecord,
  createSourceVideoRecord,
  deleteClipRecord,
  deleteMusicTrackRecord,
  deleteProcessingJobRecord,
  deleteScheduleRecord,
  deleteSourceVideoRecord,
  markSourceVideoCompleted,
  markSourceVideoFailed,
  markSourceVideoHighlightFallbackReady,
  markSourceVideoProcessing,
  retrySourceVideoInspection,
  subscribeUserOwnedCollection,
  subscribeUserSettings,
  updateClipEditedDetails,
  updateClipPublishingStatus,
  updateProcessingJobRecord,
  updateScheduleRecord,
  updateSourceVideoInspection,
  upsertClipMetadataRecord,
} from '../services/firestoreService';
import type {
  ActiveUploadItem,
  AutomationSettings,
  AutoPipelineJob,
  ClipAssetRecord,
  ClipMetadataRecord,
  ClipRecord,
  MusicTrackRecord,
  ProcessingJob,
  PublishingLogRecord,
  ScheduleRecord,
  SourceVideo,
  SubtitleStyle,
  UserSettings,
  YouTubeAccountRecord,
  YouTubePrivacyStatus,
} from '../types/studio';

interface StudioDataContextValue {
  sourceVideos: SourceVideo[];
  processingJobs: ProcessingJob[];
  clips: ClipRecord[];
  clipAssets: ClipAssetRecord[];
  clipMetadata: ClipMetadataRecord[];
  schedules: ScheduleRecord[];
  serverScheduleState: ServerScheduleState | null;
  youtubeAccounts: YouTubeAccountRecord[];
  publishingLogs: PublishingLogRecord[];
  musicTracks: MusicTrackRecord[];
  settings: UserSettings | null;
  automationSettings: AutomationSettings | null;
  autoPipelineJobs: AutoPipelineJob[];
  serverHealth: ServerHealthResponse | null;
  dataLoading: boolean;
  activeUploads: ActiveUploadItem[];
  mediaTokens: Record<string, string>;
  mediaVersions: Record<string, number>;
  transcriptsByJob: Record<string, TranscriptSegment[]>;
  startVideoUpload: (file: File, options?: { autoStart?: boolean }) => Promise<void>;
  cancelVideoUpload: (videoId: string) => void;
  dismissUploadItem: (videoId: string) => void;
  retryVideoInspection: (video: SourceVideo) => Promise<void>;
  startHighlightGeneration: (video: SourceVideo, regenerate?: boolean) => Promise<void>;
  deleteVideoAndArtifacts: (video: SourceVideo) => Promise<void>;
  deleteClipAndArtifacts: (clip: ClipRecord) => Promise<void>;
  ensureMediaToken: (videoId: string) => Promise<string>;
  ensureClipMediaToken: (clipId: string) => Promise<string>;
  ensureMusicMediaToken: (trackId: string) => Promise<string>;
  ensureBatchMediaTokens: (payload: {
    videoIds?: string[];
    clipIds?: string[];
    trackIds?: string[];
  }) => Promise<Record<string, string>>;
  renderEditedClip: (
    clip: ClipRecord,
    payload: RenderClipRequest & { title: string; description?: string }
  ) => Promise<void>;
  updateClipThumbnailFrame: (clip: ClipRecord, timestampSeconds: number) => Promise<void>;
  generateAndSaveClipMetadata: (
    clip: ClipRecord,
    context?: { transcriptSnippet?: string }
  ) => Promise<GeneratedYouTubeMetadata>;
  saveClipMetadata: (
    clipId: string,
    payload: { title: string; description: string; hashtags: string[]; keywords: string[] }
  ) => Promise<void>;
  uploadMusicTrack: (
    file: File,
    details: { title: string; artist: string; mood: string; bpm: number; licenseType: string }
  ) => Promise<void>;
  deleteMusicTrack: (track: MusicTrackRecord) => Promise<void>;
  publishClipImmediately: (
    clip: ClipRecord,
    payload: {
      title: string;
      description: string;
      tags: string[];
      privacyStatus: YouTubePrivacyStatus;
    }
  ) => Promise<PublishYouTubeResponse>;
  scheduleClipForPublishing: (
    clip: ClipRecord,
    payload: {
      title: string;
      description: string;
      tags: string[];
      privacyStatus: YouTubePrivacyStatus;
      scheduledFor: string;
      timezone: string;
    }
  ) => Promise<void>;
  toggleSchedulePause: (schedule: ScheduleRecord) => Promise<void>;
  cancelOrDeleteSchedule: (schedule: ScheduleRecord) => Promise<void>;
  syncSchedulerSettings: (dailyLimit: number, autoPublishPaused: boolean) => Promise<void>;
  syncSchedulesWithServer: () => Promise<void>;
  saveAutomationPreferences: (patch: Partial<AutomationSettings>) => Promise<AutomationSettings>;
  triggerAutoPipelineForVideo: (video: SourceVideo) => Promise<AutoPipelineJob>;
  retryAutoJob: (jobId: string) => Promise<AutoPipelineJob>;
  refreshAutoPipelineJobs: () => Promise<void>;
}

const StudioDataContext = createContext<StudioDataContextValue | null>(null);

function generateSafeId(prefix: string): string {
  const raw =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${raw}`;
}

export function StudioDataProvider({ children }: { children: React.ReactNode }) {
  const { user, authReady } = useAuth();

  const [sourceVideos, setSourceVideos] = useState<SourceVideo[]>([]);
  const [processingJobs, setProcessingJobs] = useState<ProcessingJob[]>([]);
  const [clips, setClips] = useState<ClipRecord[]>([]);
  const [clipAssets, setClipAssets] = useState<ClipAssetRecord[]>([]);
  const [clipMetadata, setClipMetadata] = useState<ClipMetadataRecord[]>([]);
  const [schedules, setSchedules] = useState<ScheduleRecord[]>([]);
  const [serverScheduleState, setServerScheduleState] = useState<ServerScheduleState | null>(null);
  const [youtubeAccounts, setYoutubeAccounts] = useState<YouTubeAccountRecord[]>([]);
  const [publishingLogs, setPublishingLogs] = useState<PublishingLogRecord[]>([]);
  const [musicTracks, setMusicTracks] = useState<MusicTrackRecord[]>([]);
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [automationSettings, setAutomationSettings] = useState<AutomationSettings | null>(null);
  const [autoPipelineJobs, setAutoPipelineJobs] = useState<AutoPipelineJob[]>([]);
  const [serverHealth, setServerHealth] = useState<ServerHealthResponse | null>(null);
  const [dataLoading, setDataLoading] = useState(true);

  const [activeUploads, setActiveUploads] = useState<ActiveUploadItem[]>([]);
  const [mediaTokens, setMediaTokens] = useState<Record<string, string>>({});
  const [mediaVersions, setMediaVersions] = useState<Record<string, number>>({});
  const [transcriptsByJob, setTranscriptsByJob] = useState<Record<string, TranscriptSegment[]>>({});

  const uploadHandlesRef = useRef<Record<string, UploadTaskHandle>>({});
  const pollTimersRef = useRef<Record<string, number>>({});
  const sourceVideosRef = useRef<SourceVideo[]>([]);
  const clipsRef = useRef<ClipRecord[]>([]);
  const schedulesRef = useRef<ScheduleRecord[]>([]);
  const settingsRef = useRef<UserSettings | null>(null);
  const clipMetadataRef = useRef<ClipMetadataRecord[]>([]);
  const clipsReadyRef = useRef(false);
  const metadataReadyRef = useRef(false);
  const schedulesReadyRef = useRef(false);
  const autoPipelineJobsRef = useRef<AutoPipelineJob[]>([]);
  const syncedTerminalSchedulesRef = useRef<Set<string>>(new Set());
  const syncedAutoInspectRef = useRef<Set<string>>(new Set());
  const syncedAutoClipRef = useRef<Set<string>>(new Set());
  const syncedAutoPubRef = useRef<Set<string>>(new Set());
  const syncedAutoCompleteRef = useRef<Set<string>>(new Set());
  const reconcilingAutoRef = useRef(false);
  const mediaTokensRef = useRef<Record<string, string>>({});
  const inFlightTokenRef = useRef<Map<string, Promise<string>>>(new Map());
  const failedTokenAtRef = useRef<Map<string, number>>(new Map());
  const batchSigningRef = useRef(false);

  useEffect(() => {
    mediaTokensRef.current = mediaTokens;
  }, [mediaTokens]);

  useEffect(() => {
    autoPipelineJobsRef.current = autoPipelineJobs;
  }, [autoPipelineJobs]);

  useEffect(() => {
    sourceVideosRef.current = sourceVideos;
  }, [sourceVideos]);

  useEffect(() => {
    clipsRef.current = clips;
  }, [clips]);

  useEffect(() => {
    clipMetadataRef.current = clipMetadata;
  }, [clipMetadata]);

  useEffect(() => {
    schedulesRef.current = schedules;
  }, [schedules]);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    return () => {
      Object.values(pollTimersRef.current).forEach((timerId) => window.clearInterval(timerId));
      pollTimersRef.current = {};
    };
  }, []);

  useEffect(() => {
    fetchServerHealth()
      .then(setServerHealth)
      .catch((err) => console.warn('Health check unavailable:', err));
  }, []);

  useEffect(() => {
    if (!authReady) return;
    if (!user) {
      setSourceVideos([]);
      setProcessingJobs([]);
      setClips([]);
      setClipAssets([]);
      setClipMetadata([]);
      setSchedules([]);
      setServerScheduleState(null);
      setYoutubeAccounts([]);
      setPublishingLogs([]);
      setMusicTracks([]);
      setSettings(null);
      setAutomationSettings(null);
      setAutoPipelineJobs([]);
      setDataLoading(false);
      return;
    }

    setDataLoading(true);
    let initialDone = false;
    const markReady = () => {
      if (!initialDone) {
        initialDone = true;
        setDataLoading(false);
      }
    };

    clipsReadyRef.current = false;
    metadataReadyRef.current = false;
    schedulesReadyRef.current = false;

    const unsubs = [
      subscribeUserOwnedCollection<SourceVideo>('source_videos', user.uid, (rows) => {
        setSourceVideos(rows);
        markReady();
      }),
      subscribeUserOwnedCollection<ProcessingJob>('processing_jobs', user.uid, setProcessingJobs),
      subscribeUserOwnedCollection<ClipRecord>(
        'clips',
        user.uid,
        (rows) => {
          clipsReadyRef.current = true;
          setClips(rows);
        },
        250
      ),
      subscribeUserOwnedCollection<ClipAssetRecord>('clip_assets', user.uid, setClipAssets, 250),
      subscribeUserOwnedCollection<ClipMetadataRecord>(
        'metadata',
        user.uid,
        (rows) => {
          metadataReadyRef.current = true;
          setClipMetadata(rows);
        },
        250
      ),
      subscribeUserOwnedCollection<ScheduleRecord>(
        'schedules',
        user.uid,
        (rows) => {
          schedulesReadyRef.current = true;
          setSchedules(rows);
        },
        250
      ),
      subscribeUserOwnedCollection<YouTubeAccountRecord>('youtube_accounts', user.uid, setYoutubeAccounts),
      subscribeUserOwnedCollection<PublishingLogRecord>('publishing_logs', user.uid, setPublishingLogs, 100),
      subscribeUserOwnedCollection<MusicTrackRecord>('music_library', user.uid, setMusicTracks),
      subscribeUserSettings(user.uid, setSettings),
    ];

    return () => {
      clipsReadyRef.current = false;
      metadataReadyRef.current = false;
      schedulesReadyRef.current = false;
      unsubs.forEach((u) => u());
    };
  }, [authReady, user]);

  const syncSchedulesWithServer = useCallback(async () => {
    if (!user) return;
    try {
      const state = await fetchServerSchedules();
      setServerScheduleState(state);

      const firestoreMap = new Map(schedulesRef.current.map((s) => [s.id, s]));
      const clipMap = new Map(clipsRef.current.map((c) => [c.id, c]));

      for (const item of state.items) {
        const fsEntry = firestoreMap.get(item.scheduleId);
        if (!fsEntry) continue;

        const targetClip = clipMap.get(item.clipId);
        const statusChanged = fsEntry.status !== item.status;
        const videoIdChanged = Boolean(item.youtubeVideoId && fsEntry.youtubeVideoId !== item.youtubeVideoId);

        if (statusChanged || videoIdChanged) {
          if (fsEntry.status !== 'published') {
            await updateScheduleRecord(item.scheduleId, {
              status: item.status,
              ...(item.youtubeVideoId ? { youtubeVideoId: item.youtubeVideoId } : {}),
              ...(item.errorMessage ? { errorMessage: item.errorMessage } : {}),
            }).catch(() => undefined);
          }

          if (targetClip && targetClip.publishingStatus !== 'published') {
            const nextPubStatus =
              item.status === 'published'
                ? 'published'
                : item.status === 'publishing'
                  ? 'uploading'
                  : item.status === 'failed'
                    ? 'failed'
                    : item.status === 'scheduled'
                      ? 'scheduled'
                      : 'pending';
            await updateClipPublishingStatus(targetClip.id, nextPubStatus).catch(() => undefined);
          }

          const logKey = `${item.scheduleId}:${item.status}`;
          if (
            (item.status === 'published' || item.status === 'failed') &&
            !syncedTerminalSchedulesRef.current.has(logKey)
          ) {
            syncedTerminalSchedulesRef.current.add(logKey);
            await createPublishingLog({
              logId: generateSafeId('log'),
              userId: user.uid,
              clipId: item.clipId,
              scheduleId: item.scheduleId,
              ...(item.youtubeVideoId ? { youtubeVideoId: item.youtubeVideoId } : {}),
              action: item.status === 'published' ? 'scheduled_publish_completed' : 'scheduled_publish_failed',
              status: item.status === 'published' ? 'success' : 'error',
              message:
                item.status === 'published'
                  ? `Scheduled Short "${item.title}" published to YouTube (${item.youtubeVideoId || 'video ready'}).`
                  : item.errorMessage || `Scheduled upload failed for "${item.title}".`,
            }).catch(() => undefined);
          }
        }
      }
    } catch {
      // Non-fatal if background poll runs before auth token stabilizes
    }
  }, [user]);

  const reconcileAutoJobsToFirestore = useCallback(
    async (jobs: AutoPipelineJob[], uid: string) => {
      if (reconcilingAutoRef.current) return;
      reconcilingAutoRef.current = true;
      try {
        if (!clipsReadyRef.current || !metadataReadyRef.current || !schedulesReadyRef.current) {
          return;
        }

        const videoMap = new Map(sourceVideosRef.current.map((v) => [v.id, v]));
        const clipMap = new Map(clipsRef.current.map((c) => [c.id, c]));
        const metadataByClipId = new Set(clipMetadataRef.current.map((m) => m.clipId));
        const scheduleClipIds = new Set(schedulesRef.current.map((s) => s.clipId));

        const tokenUpdates: Record<string, string> = {};
        for (const job of jobs) {
          if (job.videoMediaToken) {
            tokenUpdates[job.sourceVideoId] = job.videoMediaToken;
          }
          for (const c of job.clips) {
            if (c.mediaToken) {
              tokenUpdates[c.clipId] = c.mediaToken;
            }
          }
        }
        if (Object.keys(tokenUpdates).length > 0) {
          setMediaTokens((prev) => ({ ...prev, ...tokenUpdates }));
        }

        for (const job of jobs) {
          const fsVideo = videoMap.get(job.sourceVideoId);
          if (!fsVideo) continue;

          if (
            job.durationSeconds > 0 &&
            job.width &&
            job.height &&
            (fsVideo.status === 'inspecting' || fsVideo.status === 'uploaded') &&
            !syncedAutoInspectRef.current.has(job.sourceVideoId)
          ) {
            syncedAutoInspectRef.current.add(job.sourceVideoId);
            await updateSourceVideoInspection(job.sourceVideoId, {
              duration: job.durationSeconds,
              width: job.width,
              height: job.height,
              fps: job.fps || 30,
              codec: job.codec || 'h264',
              thumbnailPath: job.thumbnailPath || '',
            }).catch(() => undefined);

            setActiveUploads((prev) =>
              prev.map((item) =>
                item.videoId === job.sourceVideoId ? { ...item, phase: 'ready', progress: 100 } : item
              )
            );
          }

          for (const c of job.clips) {
            if (c.filePath && !clipMap.has(c.clipId) && !syncedAutoClipRef.current.has(c.clipId)) {
              syncedAutoClipRef.current.add(c.clipId);
              const clipSaved = await createClipRecord({
                clipId: c.clipId,
                userId: uid,
                sourceVideoId: job.sourceVideoId,
                startTime: c.startTime,
                endTime: c.endTime,
                duration: c.duration,
                title: c.title,
                description: c.description,
                highlightScore: c.highlightScore,
                reason: c.reason,
                filePath: c.filePath,
                thumbnailPath: c.thumbnailPath,
              })
                .then(() => true)
                .catch(() => false);

              if (clipSaved) {
                await upsertClipMetadataRecord({
                  metadataId: `meta_${c.clipId}`,
                  userId: uid,
                  clipId: c.clipId,
                  title: c.title,
                  description: c.description,
                  hashtags: c.hashtags?.length ? c.hashtags : ['#Shorts'],
                  keywords: c.keywords || [],
                  isUpdate: metadataByClipId.has(c.clipId),
                }).catch(() => undefined);
              }
            }

            const pubKey = `${c.clipId}:${c.status}:${c.youtubeVideoId || ''}`;
            const fsClip = clipMap.get(c.clipId);
            if (
              fsClip &&
              fsClip.publishingStatus !== 'published' &&
              !syncedAutoPubRef.current.has(pubKey) &&
              (c.status === 'published' || c.status === 'waiting_schedule' || c.status === 'failed')
            ) {
              syncedAutoPubRef.current.add(pubKey);
              const targetPubStatus =
                c.status === 'published'
                  ? 'published'
                  : c.status === 'waiting_schedule'
                    ? 'scheduled'
                    : 'failed';
              await updateClipPublishingStatus(c.clipId, targetPubStatus).catch(() => undefined);

              if (c.status === 'published' && c.youtubeVideoId && !scheduleClipIds.has(c.clipId)) {
                const schId = `sch_${c.clipId.slice(0, 24)}`;
                await createScheduleRecord({
                  scheduleId: schId,
                  userId: uid,
                  clipId: c.clipId,
                  scheduledFor: new Date().toISOString(),
                  timezone: settingsRef.current?.timezone || 'Asia/Kolkata',
                  status: 'published',
                  youtubeVideoId: c.youtubeVideoId,
                }).catch(() => undefined);

                await createPublishingLog({
                  logId: generateSafeId('log'),
                  userId: uid,
                  clipId: c.clipId,
                  youtubeVideoId: c.youtubeVideoId,
                  action: 'auto_youtube_published',
                  status: 'success',
                  message: `Auto-published "${c.title}" to YouTube (${c.watchUrl || c.youtubeVideoId}).`,
                }).catch(() => undefined);
              }
            }
          }

          if (
            (job.status === 'completed' || job.status === 'partial') &&
            fsVideo.status !== 'completed' &&
            !syncedAutoCompleteRef.current.has(job.jobId)
          ) {
            syncedAutoCompleteRef.current.add(job.jobId);
            await markSourceVideoCompleted(job.sourceVideoId, job.clipsGeneratedCount).catch(() => undefined);
          }
        }
      } finally {
        reconcilingAutoRef.current = false;
      }
    },
    []
  );

  const refreshAutoPipelineJobs = useCallback(async () => {
    if (!user) return;
    try {
      const jobs = await fetchAutomationJobs();
      setAutoPipelineJobs(jobs);
      await reconcileAutoJobsToFirestore(jobs, user.uid);
    } catch {
      // Non-fatal background refresh
    }
  }, [reconcileAutoJobsToFirestore, user]);

  useEffect(() => {
    if (!user || autoPipelineJobs.length === 0) return;
    void reconcileAutoJobsToFirestore(autoPipelineJobs, user.uid);
  }, [user, autoPipelineJobs, sourceVideos.length, clips.length, reconcileAutoJobsToFirestore]);

  useEffect(() => {
    if (!authReady || !user) return;
    void fetchAutomationSettings()
      .then(setAutomationSettings)
      .catch(() => undefined);
    void refreshAutoPipelineJobs();
    void syncSchedulesWithServer();

    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const hasActiveQueue = schedulesRef.current.some(
        (s) => s.status === 'scheduled' || s.status === 'publishing'
      );
      if (hasActiveQueue) {
        void syncSchedulesWithServer();
      }
    }, 15000);

    const autoTimer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      const hasActiveAutoJob = autoPipelineJobsRef.current.some(
        (j) => j.status === 'queued' || j.status === 'running'
      );
      if (hasActiveAutoJob) {
        void refreshAutoPipelineJobs();
      }
    }, 4000);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refreshAutoPipelineJobs();
        if (schedulesRef.current.some((s) => s.status === 'scheduled' || s.status === 'publishing')) {
          void syncSchedulesWithServer();
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.clearInterval(timer);
      window.clearInterval(autoTimer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [authReady, user, refreshAutoPipelineJobs, syncSchedulesWithServer]);

  const ensureMediaToken = useCallback(async (videoId: string): Promise<string> => {
    const existing = mediaTokensRef.current[videoId];
    if (existing) return existing;
    const inflightKey = `video:${videoId}`;
    const inflight = inFlightTokenRef.current.get(inflightKey);
    if (inflight) return inflight;

    const req = signMediaAccess(videoId)
      .then((token) => {
        mediaTokensRef.current = { ...mediaTokensRef.current, [videoId]: token };
        setMediaTokens((prev) => (prev[videoId] === token ? prev : { ...prev, [videoId]: token }));
        failedTokenAtRef.current.delete(inflightKey);
        return token;
      })
      .catch((err) => {
        failedTokenAtRef.current.set(inflightKey, Date.now());
        throw err;
      })
      .finally(() => {
        inFlightTokenRef.current.delete(inflightKey);
      });

    inFlightTokenRef.current.set(inflightKey, req);
    return req;
  }, []);

  const ensureClipMediaToken = useCallback(async (clipId: string): Promise<string> => {
    const existing = mediaTokensRef.current[clipId];
    if (existing) return existing;
    const inflightKey = `clip:${clipId}`;
    const inflight = inFlightTokenRef.current.get(inflightKey);
    if (inflight) return inflight;

    const req = signClipMediaAccess(clipId)
      .then((token) => {
        mediaTokensRef.current = { ...mediaTokensRef.current, [clipId]: token };
        setMediaTokens((prev) => (prev[clipId] === token ? prev : { ...prev, [clipId]: token }));
        failedTokenAtRef.current.delete(inflightKey);
        return token;
      })
      .catch((err) => {
        failedTokenAtRef.current.set(inflightKey, Date.now());
        throw err;
      })
      .finally(() => {
        inFlightTokenRef.current.delete(inflightKey);
      });

    inFlightTokenRef.current.set(inflightKey, req);
    return req;
  }, []);

  const ensureMusicMediaToken = useCallback(async (trackId: string): Promise<string> => {
    const existing = mediaTokensRef.current[trackId];
    if (existing) return existing;
    const inflightKey = `track:${trackId}`;
    const inflight = inFlightTokenRef.current.get(inflightKey);
    if (inflight) return inflight;

    const req = signMusicMediaAccess(trackId)
      .then((token) => {
        mediaTokensRef.current = { ...mediaTokensRef.current, [trackId]: token };
        setMediaTokens((prev) => (prev[trackId] === token ? prev : { ...prev, [trackId]: token }));
        failedTokenAtRef.current.delete(inflightKey);
        return token;
      })
      .catch((err) => {
        failedTokenAtRef.current.set(inflightKey, Date.now());
        throw err;
      })
      .finally(() => {
        inFlightTokenRef.current.delete(inflightKey);
      });

    inFlightTokenRef.current.set(inflightKey, req);
    return req;
  }, []);

  const ensureBatchMediaTokens = useCallback(
    async (payload: {
      videoIds?: string[];
      clipIds?: string[];
      trackIds?: string[];
    }): Promise<Record<string, string>> => {
      if (batchSigningRef.current) return {};
      const now = Date.now();
      const COOLDOWN_MS = 30_000;

      const filterMissing = (ids: string[] | undefined, prefix: string) =>
        Array.from(new Set(ids || [])).filter((id) => {
          if (!id || mediaTokensRef.current[id]) return false;
          if (inFlightTokenRef.current.has(`${prefix}:${id}`)) return false;
          const failedAt = failedTokenAtRef.current.get(`${prefix}:${id}`);
          return !failedAt || now - failedAt > COOLDOWN_MS;
        });

      const videoIds = filterMissing(payload.videoIds, 'video');
      const clipIds = filterMissing(payload.clipIds, 'clip');
      const trackIds = filterMissing(payload.trackIds, 'track');

      if (videoIds.length === 0 && clipIds.length === 0 && trackIds.length === 0) {
        return {};
      }

      batchSigningRef.current = true;
      try {
        const tokens = await signMediaAccessBatch({ videoIds, clipIds, trackIds });
        const entries = Object.entries(tokens);
        if (entries.length > 0) {
          mediaTokensRef.current = { ...mediaTokensRef.current, ...tokens };
          setMediaTokens((prev) => ({ ...prev, ...tokens }));
        }
        for (const id of videoIds) {
          if (!tokens[id]) failedTokenAtRef.current.set(`video:${id}`, now);
        }
        for (const id of clipIds) {
          if (!tokens[id]) failedTokenAtRef.current.set(`clip:${id}`, now);
        }
        for (const id of trackIds) {
          if (!tokens[id]) failedTokenAtRef.current.set(`track:${id}`, now);
        }
        return tokens;
      } catch {
        for (const id of videoIds) failedTokenAtRef.current.set(`video:${id}`, now);
        for (const id of clipIds) failedTokenAtRef.current.set(`clip:${id}`, now);
        for (const id of trackIds) failedTokenAtRef.current.set(`track:${id}`, now);
        return {};
      } finally {
        batchSigningRef.current = false;
      }
    },
    []
  );

  const runInspectionPipeline = useCallback(
    async (videoId: string, uid: string, jobId: string) => {
      try {
        const inspected = await inspectUploadedVideo(videoId);
        setMediaTokens((prev) => ({ ...prev, [videoId]: inspected.mediaToken }));

        await updateSourceVideoInspection(videoId, {
          duration: inspected.duration,
          width: inspected.width,
          height: inspected.height,
          fps: inspected.fps,
          codec: inspected.codec,
          thumbnailPath: inspected.thumbnailPath,
        });

        await updateProcessingJobRecord(jobId, {
          status: 'completed',
          progress: 100,
        });

        await createPublishingLog({
          logId: generateSafeId('log'),
          userId: uid,
          action: 'video_inspected',
          status: 'success',
          message: `Video ready (${inspected.width}x${inspected.height}, ${inspected.duration}s, ${inspected.codec}).`,
        });

        setActiveUploads((prev) =>
          prev.map((item) =>
            item.videoId === videoId ? { ...item, phase: 'ready', progress: 100 } : item
          )
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : 'FFprobe inspection failed.';
        await markSourceVideoFailed(videoId, message).catch(() => undefined);
        await updateProcessingJobRecord(jobId, {
          status: 'failed',
          progress: 0,
          errorMessage: message,
        }).catch(() => undefined);

        await createPublishingLog({
          logId: generateSafeId('log'),
          userId: uid,
          action: 'video_inspection_failed',
          status: 'error',
          message,
        }).catch(() => undefined);

        setActiveUploads((prev) =>
          prev.map((item) =>
            item.videoId === videoId ? { ...item, phase: 'failed', errorMessage: message } : item
          )
        );
      }
    },
    []
  );

  const startVideoUpload = useCallback(
    async (file: File, options?: { autoStart?: boolean }) => {
      if (!user) {
        throw new Error('Please sign in before uploading videos.');
      }

      const autoStart = options?.autoStart !== false;
      const videoId = generateSafeId('vid');
      const jobId = generateSafeId('job');

      setActiveUploads((prev) => [
        {
          videoId,
          filename: file.name,
          fileSize: file.size,
          mimeType: file.type || 'video/mp4',
          phase: 'uploading',
          progress: 0,
          uploadedBytes: 0,
        },
        ...prev,
      ]);

      const handle = uploadVideoWithProgress(
        file,
        videoId,
        (loaded, _total, percent) => {
          setActiveUploads((prev) =>
            prev.map((item) =>
              item.videoId === videoId
                ? { ...item, progress: percent, uploadedBytes: loaded }
                : item
            )
          );
        },
        { autoStart }
      );

      uploadHandlesRef.current[videoId] = handle;

      try {
        const uploaded = await handle.promise;
        delete uploadHandlesRef.current[videoId];

        setMediaTokens((prev) => ({ ...prev, [videoId]: uploaded.mediaToken }));
        setActiveUploads((prev) =>
          prev.map((item) =>
            item.videoId === videoId
              ? {
                  ...item,
                  phase: uploaded.autoPipelineJobId ? 'ready' : 'inspecting',
                  progress: 100,
                }
              : item
          )
        );

        await createSourceVideoRecord({
          videoId,
          userId: user.uid,
          filename: uploaded.filename,
          originalName: uploaded.originalName,
          mimeType: uploaded.mimeType,
          fileSize: uploaded.fileSize,
          filePath: uploaded.filePath,
          storageProvider: uploaded.storageProvider,
        });

        await createPublishingLog({
          logId: generateSafeId('log'),
          userId: user.uid,
          action: uploaded.autoPipelineJobId ? 'auto_pipeline_started' : 'video_uploaded',
          status: 'info',
          message: uploaded.autoPipelineJobId
            ? `Uploaded "${uploaded.originalName}" and automatically launched server Video-to-Shorts pipeline (${uploaded.autoPipelineJobId}).`
            : `Uploaded "${uploaded.originalName}" to ${uploaded.storageProvider} storage.`,
        });

        if (uploaded.autoPipelineJobId) {
          void refreshAutoPipelineJobs();
        } else {
          await createProcessingJobRecord({
            jobId,
            userId: user.uid,
            sourceVideoId: videoId,
            stage: 'upload_inspection',
            idempotencyKey: `inspect_${videoId}`,
          });
          void runInspectionPipeline(videoId, user.uid, jobId);
        }
      } catch (err) {
        delete uploadHandlesRef.current[videoId];
        const isCancelled = err instanceof DOMException && err.name === 'AbortError';
        const message = err instanceof Error ? err.message : 'Upload failed.';
        setActiveUploads((prev) =>
          prev.map((item) =>
            item.videoId === videoId
              ? {
                  ...item,
                  phase: isCancelled ? 'cancelled' : 'failed',
                  errorMessage: isCancelled ? 'Upload cancelled.' : message,
                }
              : item
          )
        );
        if (!isCancelled) {
          throw err;
        }
      }
    },
    [refreshAutoPipelineJobs, runInspectionPipeline, user]
  );

  const cancelVideoUpload = useCallback((videoId: string) => {
    const handle = uploadHandlesRef.current[videoId];
    if (handle) {
      handle.abort();
      delete uploadHandlesRef.current[videoId];
    }
  }, []);

  const dismissUploadItem = useCallback((videoId: string) => {
    setActiveUploads((prev) => prev.filter((item) => item.videoId !== videoId));
  }, []);

  const retryVideoInspection = useCallback(
    async (video: SourceVideo) => {
      if (!user) return;
      await retrySourceVideoInspection(video.id);
      const existingJob = processingJobs.find(
        (j) => j.sourceVideoId === video.id && j.stage === 'upload_inspection'
      );
      const jobId = existingJob?.id || generateSafeId('job');
      const nextRetry = (existingJob?.retryCount ?? 0) + 1;

      if (existingJob && (existingJob.status === 'failed' || existingJob.status === 'cancelled')) {
        await updateProcessingJobRecord(jobId, {
          status: 'queued',
          progress: 25,
          errorMessage: '',
          retryCount: nextRetry,
        });
        await updateProcessingJobRecord(jobId, {
          status: 'running',
          progress: 45,
        });
      } else {
        await createProcessingJobRecord({
          jobId,
          userId: user.uid,
          sourceVideoId: video.id,
          stage: 'upload_inspection',
          idempotencyKey: `inspect_${video.id}_${nextRetry}`,
        });
      }

      await runInspectionPipeline(video.id, user.uid, jobId);
    },
    [processingJobs, runInspectionPipeline, user]
  );

  const startHighlightGeneration = useCallback(
    async (video: SourceVideo, regenerate = false) => {
      if (!user) {
        throw new Error('Please sign in before generating highlights.');
      }
      if (video.status !== 'ready' && video.status !== 'completed') {
        throw new Error('Video must finish inspection before AI highlight extraction can run.');
      }

      const previousStatus = video.status;
      await markSourceVideoProcessing(video.id);

      const preferredStyle: SubtitleStyle = settingsRef.current?.defaultSubtitleStyle || 'clean';

      let initialJob;
      try {
        initialJob = await processVideoHighlights(video.id, {
          maxClips: automationSettings?.maxClipsPerVideo ?? 60,
          regenerate,
          subtitleStyle: preferredStyle,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unable to start AI highlight detection.';
        await markSourceVideoHighlightFallbackReady(video.id, message).catch(() => undefined);
        throw err;
      }

      await createProcessingJobRecord({
        jobId: initialJob.jobId,
        userId: user.uid,
        sourceVideoId: video.id,
        stage: initialJob.stage,
        idempotencyKey: `highlights_${video.id}_${Date.now()}`,
        progress: initialJob.progress,
      });

      await createPublishingLog({
        logId: generateSafeId('log'),
        userId: user.uid,
        action: regenerate ? 'highlights_regenerating' : 'highlights_started',
        status: 'info',
        message: `${regenerate ? 'Regenerating' : 'Started'} AI highlight detection for "${video.originalName}".`,
      }).catch(() => undefined);

      let lastStage = initialJob.stage;
      let lastProgress = initialJob.progress;
      let settling = false;

      const timerId = window.setInterval(() => {
        if (settling) return;
        void (async () => {
          try {
            const snap = await fetchHighlightJob(initialJob.jobId);

            if (snap.transcriptSegments.length > 0) {
              setTranscriptsByJob((prev) => ({
                ...prev,
                [initialJob.jobId]: snap.transcriptSegments,
              }));
            }

            if (snap.status === 'running' || snap.status === 'queued') {
              if (snap.stage !== lastStage || snap.progress !== lastProgress) {
                lastStage = snap.stage;
                lastProgress = snap.progress;
                await updateProcessingJobRecord(initialJob.jobId, {
                  stage: snap.stage,
                  status: snap.status,
                  progress: snap.progress,
                }).catch(() => undefined);
              }
              return;
            }

            settling = true;
            window.clearInterval(timerId);
            delete pollTimersRef.current[initialJob.jobId];

            if (snap.status === 'completed') {
              if (regenerate) {
                const existingClips = clipsRef.current.filter((c) => c.sourceVideoId === video.id);
                await Promise.all(
                  existingClips.map(async (oldClip) => {
                    await deleteServerClip(oldClip.id).catch(() => undefined);
                    await deleteClipRecord(oldClip.id).catch(() => undefined);
                  })
                );
              }

              const tokenPatch: Record<string, string> = {};
              const versionPatch: Record<string, number> = {};
              const nowVer = Date.now();
              snap.clips.forEach((c) => {
                tokenPatch[c.clipId] = c.mediaToken;
                versionPatch[c.clipId] = nowVer;
              });
              setMediaTokens((prev) => ({ ...prev, ...tokenPatch }));
              setMediaVersions((prev) => ({ ...prev, ...versionPatch }));

              await Promise.all(
                snap.clips.map((c) =>
                  createClipRecord({
                    clipId: c.clipId,
                    userId: user.uid,
                    sourceVideoId: video.id,
                    startTime: c.startTime,
                    endTime: c.endTime,
                    duration: c.duration,
                    title: c.title,
                    description: c.description,
                    highlightScore: c.highlightScore,
                    reason: c.reason,
                    filePath: c.filePath,
                    thumbnailPath: c.thumbnailPath,
                  })
                )
              );

              await updateProcessingJobRecord(initialJob.jobId, {
                stage: 'clip_rendering',
                status: 'completed',
                progress: 100,
              }).catch(() => undefined);

              await markSourceVideoCompleted(video.id, snap.clips.length);

              await createPublishingLog({
                logId: generateSafeId('log'),
                userId: user.uid,
                action: 'highlights_generated',
                status: 'success',
                message: `Generated ${snap.clips.length} vertical 9:16 highlight clip(s) from "${video.originalName}".`,
              }).catch(() => undefined);
            } else if (snap.status === 'failed') {
              const errMsg = snap.errorMessage || 'AI highlight generation failed.';
              await updateProcessingJobRecord(initialJob.jobId, {
                stage: snap.stage,
                status: 'failed',
                progress: snap.progress,
                errorMessage: errMsg,
              }).catch(() => undefined);

              if (previousStatus === 'completed') {
                await markSourceVideoCompleted(
                  video.id,
                  clipsRef.current.filter((c) => c.sourceVideoId === video.id).length
                ).catch(() => undefined);
              } else {
                await markSourceVideoHighlightFallbackReady(video.id, errMsg).catch(() => undefined);
              }

              await createPublishingLog({
                logId: generateSafeId('log'),
                userId: user.uid,
                action: 'highlights_failed',
                status: 'error',
                message: errMsg,
              }).catch(() => undefined);
            }
          } catch (pollErr) {
            console.warn('Highlight job polling warning:', pollErr);
          }
        })();
      }, 2000);

      pollTimersRef.current[initialJob.jobId] = timerId;
    },
    [user]
  );

  const renderEditedClip = useCallback(
    async (
      clip: ClipRecord,
      payload: RenderClipRequest & { title: string; description?: string }
    ) => {
      if (!user) throw new Error('Sign in required to render clips.');
      const rendered = await renderClipWithEffects(clip.id, {
        sourceVideoId: payload.sourceVideoId,
        startTime: payload.startTime,
        endTime: payload.endTime,
        framingMode: payload.framingMode,
        subtitleStyle: payload.subtitleStyle,
        burnSubtitles: payload.burnSubtitles,
        captionText: payload.captionText,
        musicTrackId: payload.musicTrackId,
        musicVolume: payload.musicVolume,
        thumbnailTimestamp: payload.thumbnailTimestamp,
      });

      const ver = Date.now();
      setMediaTokens((prev) => ({ ...prev, [clip.id]: rendered.mediaToken }));
      setMediaVersions((prev) => ({ ...prev, [clip.id]: ver }));

      if (clip.publishingStatus !== 'published') {
        await updateClipEditedDetails(clip.id, {
          title: payload.title,
          description: payload.description,
          startTime: rendered.startTime,
          endTime: rendered.endTime,
          duration: rendered.duration,
          filePath: rendered.filePath,
          thumbnailPath: rendered.thumbnailPath,
        });
      }

      await createClipAssetRecord({
        assetId: generateSafeId('ast'),
        userId: user.uid,
        clipId: clip.id,
        assetType: 'vertical_video',
        filePath: rendered.filePath,
        subtitleStyle: rendered.subtitleStyle,
        ...(payload.musicTrackId ? { musicTrackId: payload.musicTrackId } : {}),
      });

      await createPublishingLog({
        logId: generateSafeId('log'),
        userId: user.uid,
        clipId: clip.id,
        action: 'clip_rendered',
        status: 'success',
        message: `Rendered 9:16 vertical clip "${payload.title}" (${rendered.framingMode}, ${rendered.subtitleStyle} captions${rendered.hasMusic ? ', ducked music' : ''}).`,
      }).catch(() => undefined);
    },
    [user]
  );

  const updateClipThumbnailFrame = useCallback(
    async (clip: ClipRecord, timestampSeconds: number) => {
      if (!user) throw new Error('Sign in required.');
      const result = await captureClipThumbnail(clip.id, timestampSeconds);
      setMediaTokens((prev) => ({ ...prev, [clip.id]: result.mediaToken }));
      setMediaVersions((prev) => ({ ...prev, [clip.id]: result.updatedAt }));

      await createClipAssetRecord({
        assetId: generateSafeId('ast'),
        userId: user.uid,
        clipId: clip.id,
        assetType: 'thumbnail',
        filePath: result.thumbnailPath,
      });

      await createPublishingLog({
        logId: generateSafeId('log'),
        userId: user.uid,
        clipId: clip.id,
        action: 'thumbnail_captured',
        status: 'info',
        message: `Updated thumbnail frame at ${timestampSeconds.toFixed(1)}s for "${clip.title}".`,
      }).catch(() => undefined);
    },
    [user]
  );

  const saveClipMetadata = useCallback(
    async (
      clipId: string,
      payload: { title: string; description: string; hashtags: string[]; keywords: string[] }
    ) => {
      if (!user) throw new Error('Sign in required.');
      const metadataId = `meta_${clipId}`;
      const existing = clipMetadata.find((m) => m.id === metadataId || m.clipId === clipId);
      try {
        await upsertClipMetadataRecord({
          metadataId: existing?.id || metadataId,
          userId: user.uid,
          clipId,
          title: payload.title,
          description: payload.description,
          hashtags: payload.hashtags,
          keywords: payload.keywords,
          isUpdate: Boolean(existing),
        });
      } catch (err) {
        const localClip = clipsRef.current.find((c) => c.id === clipId);
        if (localClip) {
          await createClipRecord({
            clipId: localClip.id,
            userId: user.uid,
            sourceVideoId: localClip.sourceVideoId,
            startTime: localClip.startTime,
            endTime: localClip.endTime,
            duration: localClip.duration,
            title: localClip.title,
            description: localClip.description,
            highlightScore: localClip.highlightScore,
            reason: localClip.reason,
            filePath: localClip.filePath,
            thumbnailPath: localClip.thumbnailPath,
          });
          await upsertClipMetadataRecord({
            metadataId: existing?.id || metadataId,
            userId: user.uid,
            clipId,
            title: payload.title,
            description: payload.description,
            hashtags: payload.hashtags,
            keywords: payload.keywords,
            isUpdate: Boolean(existing),
          });
          return;
        }
        throw err;
      }
    },
    [clipMetadata, user]
  );

  const generateAndSaveClipMetadata = useCallback(
    async (clip: ClipRecord, context?: { transcriptSnippet?: string }) => {
      if (!user) throw new Error('Sign in required.');
      const generated = await generateClipYouTubeMetadata(clip.id, {
        title: clip.title,
        description: clip.description,
        reason: clip.reason,
        transcriptSnippet: context?.transcriptSnippet,
      });

      await saveClipMetadata(clip.id, generated);

      await createPublishingLog({
        logId: generateSafeId('log'),
        userId: user.uid,
        clipId: clip.id,
        action: 'metadata_generated',
        status: 'success',
        message: `Generated AI YouTube SEO metadata for "${clip.title}".`,
      }).catch(() => undefined);

      return generated;
    },
    [saveClipMetadata, user]
  );

  const uploadMusicTrack = useCallback(
    async (
      file: File,
      details: { title: string; artist: string; mood: string; bpm: number; licenseType: string }
    ) => {
      if (!user) throw new Error('Sign in required to upload music.');
      const trackId = generateSafeId('trk');
      const uploaded = await uploadMusicTrackFile(file, trackId);
      setMediaTokens((prev) => ({ ...prev, [trackId]: uploaded.mediaToken }));

      await createMusicTrackRecord({
        trackId,
        userId: user.uid,
        title: details.title,
        artist: details.artist,
        mood: details.mood,
        bpm: details.bpm,
        duration: uploaded.duration,
        licenseType: details.licenseType,
        filePath: uploaded.filePath,
      });

      await createPublishingLog({
        logId: generateSafeId('log'),
        userId: user.uid,
        action: 'music_uploaded',
        status: 'info',
        message: `Added licensed audio track "${details.title}" (${uploaded.duration.toFixed(1)}s).`,
      }).catch(() => undefined);
    },
    [user]
  );

  const deleteMusicTrack = useCallback(
    async (track: MusicTrackRecord) => {
      if (!user) return;
      await deleteServerMusicTrack(track.id);
      await deleteMusicTrackRecord(track.id);
    },
    [user]
  );

  const publishClipImmediately = useCallback(
    async (
      clip: ClipRecord,
      payload: {
        title: string;
        description: string;
        tags: string[];
        privacyStatus: YouTubePrivacyStatus;
      }
    ): Promise<PublishYouTubeResponse> => {
      if (!user) throw new Error('Sign in required to publish.');
      if (clip.publishingStatus === 'published') {
        throw new Error('This clip has already been published to YouTube.');
      }

      await updateClipPublishingStatus(clip.id, 'uploading');

      try {
        const result = await publishClipToYouTube(clip.id, payload);
        await updateClipPublishingStatus(clip.id, 'published');

        const matchingSchedule = schedulesRef.current.find(
          (s) => s.clipId === clip.id && s.status !== 'published'
        );
        if (matchingSchedule) {
          await updateScheduleRecord(matchingSchedule.id, {
            status: 'published',
            youtubeVideoId: result.youtubeVideoId,
          }).catch(() => undefined);
          await deleteServerSchedule(matchingSchedule.id).catch(() => undefined);
        } else {
          // Record a published schedule entry so Analytics & History track this YouTube video ID
          const acct = youtubeAccounts.find((a) => a.status === 'connected');
          await createScheduleRecord({
            scheduleId: generateSafeId('sch'),
            userId: user.uid,
            clipId: clip.id,
            ...(acct ? { youtubeAccountId: acct.id } : {}),
            scheduledFor: new Date().toISOString(),
            timezone: settingsRef.current?.timezone || 'Asia/Kolkata',
            status: 'published',
            youtubeVideoId: result.youtubeVideoId,
          }).catch(() => undefined);
        }

        await createPublishingLog({
          logId: generateSafeId('log'),
          userId: user.uid,
          clipId: clip.id,
          youtubeVideoId: result.youtubeVideoId,
          action: 'youtube_published',
          status: 'success',
          message: `Published "${payload.title}" to YouTube (${result.privacyStatus}) — ${result.youtubeUrl}`,
        }).catch(() => undefined);

        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : 'YouTube upload failed.';
        await updateClipPublishingStatus(clip.id, 'failed').catch(() => undefined);
        await createPublishingLog({
          logId: generateSafeId('log'),
          userId: user.uid,
          clipId: clip.id,
          action: 'youtube_publish_failed',
          status: 'error',
          message,
        }).catch(() => undefined);
        throw err;
      }
    },
    [user, youtubeAccounts]
  );

  const scheduleClipForPublishing = useCallback(
    async (
      clip: ClipRecord,
      payload: {
        title: string;
        description: string;
        tags: string[];
        privacyStatus: YouTubePrivacyStatus;
        scheduledFor: string;
        timezone: string;
      }
    ) => {
      if (!user) throw new Error('Sign in required to schedule publishing.');
      if (clip.publishingStatus === 'published') {
        throw new Error('This clip has already been published.');
      }

      const scheduleId = generateSafeId('sch');
      await upsertServerSchedule({
        scheduleId,
        clipId: clip.id,
        title: payload.title,
        description: payload.description,
        tags: payload.tags,
        privacyStatus: payload.privacyStatus,
        scheduledFor: payload.scheduledFor,
        timezone: payload.timezone,
      });

      const acct = youtubeAccounts.find((a) => a.status === 'connected');
      await createScheduleRecord({
        scheduleId,
        userId: user.uid,
        clipId: clip.id,
        ...(acct ? { youtubeAccountId: acct.id } : {}),
        scheduledFor: payload.scheduledFor,
        timezone: payload.timezone,
        status: 'scheduled',
      });

      await updateClipPublishingStatus(clip.id, 'scheduled').catch(() => undefined);

      await createPublishingLog({
        logId: generateSafeId('log'),
        userId: user.uid,
        clipId: clip.id,
        scheduleId,
        action: 'clip_scheduled',
        status: 'info',
        message: `Scheduled "${payload.title}" for ${new Date(payload.scheduledFor).toLocaleString()} (${payload.timezone}).`,
      }).catch(() => undefined);

      await syncSchedulesWithServer();
    },
    [syncSchedulesWithServer, user, youtubeAccounts]
  );

  const toggleSchedulePause = useCallback(
    async (schedule: ScheduleRecord) => {
      if (schedule.status === 'published') return;
      const nextStatus = schedule.status === 'paused' ? 'scheduled' : 'paused';
      await setServerScheduleStatus(schedule.id, nextStatus).catch(() => undefined);
      await updateScheduleRecord(schedule.id, { status: nextStatus });
      await syncSchedulesWithServer();
    },
    [syncSchedulesWithServer]
  );

  const cancelOrDeleteSchedule = useCallback(
    async (schedule: ScheduleRecord) => {
      await deleteServerSchedule(schedule.id).catch(() => undefined);
      await deleteScheduleRecord(schedule.id);
      const targetClip = clipsRef.current.find((c) => c.id === schedule.clipId);
      if (targetClip && targetClip.publishingStatus === 'scheduled') {
        await updateClipPublishingStatus(targetClip.id, 'pending').catch(() => undefined);
      }
      await syncSchedulesWithServer();
    },
    [syncSchedulesWithServer]
  );

  const syncSchedulerSettings = useCallback(
    async (dailyLimit: number, autoPublishPaused: boolean) => {
      const updated = await updateServerScheduleSettings({ dailyLimit, autoPublishPaused });
      setServerScheduleState(updated);
    },
    []
  );

  const deleteClipAndArtifacts = useCallback(
    async (clip: ClipRecord) => {
      if (!user) return;
      await deleteServerClip(clip.id);
      await deleteClipRecord(clip.id);
      await createPublishingLog({
        logId: generateSafeId('log'),
        userId: user.uid,
        clipId: clip.id,
        action: 'clip_deleted',
        status: 'info',
        message: `Deleted highlight clip "${clip.title}".`,
      }).catch(() => undefined);
    },
    [user]
  );

  const deleteVideoAndArtifacts = useCallback(
    async (video: SourceVideo) => {
      if (!user) return;
      await deleteServerVideo(video.id);
      const relatedClips = clips.filter((c) => c.sourceVideoId === video.id);
      await Promise.all(
        relatedClips.map(async (c) => {
          await deleteServerClip(c.id).catch(() => undefined);
          await deleteClipRecord(c.id).catch(() => undefined);
        })
      );
      const relatedJobs = processingJobs.filter((j) => j.sourceVideoId === video.id);
      await Promise.all(relatedJobs.map((j) => deleteProcessingJobRecord(j.id).catch(() => undefined)));
      await deleteSourceVideoRecord(video.id);
      await createPublishingLog({
        logId: generateSafeId('log'),
        userId: user.uid,
        action: 'video_deleted',
        status: 'info',
        message: `Removed "${video.originalName}" from studio library and disk storage.`,
      }).catch(() => undefined);
    },
    [clips, processingJobs, user]
  );

  const saveAutomationPreferences = useCallback(
    async (patch: Partial<AutomationSettings>): Promise<AutomationSettings> => {
      const saved = await updateAutomationSettings(patch);
      setAutomationSettings(saved);
      return saved;
    },
    []
  );

  const triggerAutoPipelineForVideo = useCallback(
    async (video: SourceVideo): Promise<AutoPipelineJob> => {
      const job = await startAutomationPipelineForVideo(video.id, video.originalName);
      await refreshAutoPipelineJobs();
      return job;
    },
    [refreshAutoPipelineJobs]
  );

  const retryAutoJob = useCallback(
    async (jobId: string): Promise<AutoPipelineJob> => {
      const job = await retryAutomationPipelineJob(jobId);
      await refreshAutoPipelineJobs();
      return job;
    },
    [refreshAutoPipelineJobs]
  );

  return (
    <StudioDataContext.Provider
      value={{
        sourceVideos,
        processingJobs,
        clips,
        clipAssets,
        clipMetadata,
        schedules,
        serverScheduleState,
        youtubeAccounts,
        publishingLogs,
        musicTracks,
        settings,
        automationSettings,
        autoPipelineJobs,
        serverHealth,
        dataLoading,
        activeUploads,
        mediaTokens,
        mediaVersions,
        transcriptsByJob,
        startVideoUpload,
        cancelVideoUpload,
        dismissUploadItem,
        retryVideoInspection,
        startHighlightGeneration,
        deleteVideoAndArtifacts,
        deleteClipAndArtifacts,
        ensureMediaToken,
        ensureClipMediaToken,
        ensureMusicMediaToken,
        ensureBatchMediaTokens,
        renderEditedClip,
        updateClipThumbnailFrame,
        generateAndSaveClipMetadata,
        saveClipMetadata,
        uploadMusicTrack,
        deleteMusicTrack,
        publishClipImmediately,
        scheduleClipForPublishing,
        toggleSchedulePause,
        cancelOrDeleteSchedule,
        syncSchedulerSettings,
        syncSchedulesWithServer,
        saveAutomationPreferences,
        triggerAutoPipelineForVideo,
        retryAutoJob,
        refreshAutoPipelineJobs,
      }}
    >
      {children}
    </StudioDataContext.Provider>
  );
}

export function useStudioData(): StudioDataContextValue {
  const ctx = useContext(StudioDataContext);
  if (!ctx) {
    throw new Error('useStudioData must be used inside StudioDataProvider.');
  }
  return ctx;
}

