import { auth } from './firebase';
import type {
  AutomationSettings,
  AutoPipelineJob,
  SubtitleStyle,
  VerticalFramingMode,
  YouTubePrivacyStatus,
} from '../types/studio';

export interface ServerHealthResponse {
  ok: boolean;
  storageProvider: 'local' | 's3';
  ffmpegAvailable: boolean;
  maxUploadSizeMb: number;
  youtubeOAuthConfigured?: boolean;
  youtubeSecrets?: {
    clientId: boolean;
    clientSecret: boolean;
    encryptionKey: boolean;
  };
  geminiConfigured?: boolean;
}

export interface UploadVideoResponse {
  videoId: string;
  filename: string;
  originalName: string;
  mimeType: string;
  fileSize: number;
  filePath: string;
  storageProvider: 'local' | 's3';
  mediaToken: string;
  autoPipelineJobId?: string;
}

export interface InspectVideoResponse {
  videoId: string;
  duration: number;
  width: number;
  height: number;
  fps: number;
  codec: string;
  hasAudio: boolean;
  thumbnailPath: string;
  mediaToken: string;
}

async function getAuthHeader(): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('You must be signed in to perform this action.');
  }
  const token = await user.getIdToken();
  return `Bearer ${token}`;
}

export async function fetchServerHealth(): Promise<ServerHealthResponse> {
  const res = await fetch('/api/health');
  if (!res.ok) {
    throw new Error('Backend server health check failed.');
  }
  return res.json() as Promise<ServerHealthResponse>;
}

export interface UploadTaskHandle {
  promise: Promise<UploadVideoResponse>;
  abort: () => void;
}

export function uploadVideoWithProgress(
  file: File,
  videoId: string,
  onProgress: (loadedBytes: number, totalBytes: number, percent: number) => void,
  options?: { autoStart?: boolean }
): UploadTaskHandle {
  const xhr = new XMLHttpRequest();

  const promise = (async () => {
    const authorization = await getAuthHeader();

    return await new Promise<UploadVideoResponse>((resolve, reject) => {
      xhr.open('POST', '/api/videos/upload');
      xhr.setRequestHeader('Authorization', authorization);

      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          const percent = Math.min(100, Math.round((event.loaded / event.total) * 100));
          onProgress(event.loaded, event.total, percent);
        }
      };

      xhr.onload = () => {
        try {
          const parsed = JSON.parse(xhr.responseText || '{}') as UploadVideoResponse & { error?: string };
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.error || `Upload failed with status ${xhr.status}.`));
          }
        } catch {
          reject(new Error(`Upload failed with status ${xhr.status}.`));
        }
      };

      xhr.onerror = () => {
        reject(new Error('Network error while uploading video.'));
      };

      xhr.onabort = () => {
        reject(new DOMException('Upload cancelled by user.', 'AbortError'));
      };

      const formData = new FormData();
      formData.append('videoId', videoId);
      formData.append('autoStart', options?.autoStart === false ? 'false' : 'true');
      formData.append('video', file);
      xhr.send(formData);
    });
  })();

  return {
    promise,
    abort: () => xhr.abort(),
  };
}

export async function inspectUploadedVideo(videoId: string): Promise<InspectVideoResponse> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/videos/${encodeURIComponent(videoId)}/inspect`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
  });

  const data = (await res.json()) as InspectVideoResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to inspect video metadata.');
  }
  return data;
}

export async function signMediaAccess(videoId: string): Promise<string> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/media/sign', {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ videoId }),
  });

  const data = (await res.json()) as { mediaToken?: string; error?: string };
  if (!res.ok || !data.mediaToken) {
    throw new Error(data.error || 'Unable to authorize video playback.');
  }
  return data.mediaToken;
}

export async function signClipMediaAccess(clipId: string): Promise<string> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/media/sign', {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ clipId }),
  });

  const data = (await res.json()) as { mediaToken?: string; error?: string };
  if (!res.ok || !data.mediaToken) {
    throw new Error(data.error || 'Unable to authorize clip playback.');
  }
  return data.mediaToken;
}

export async function deleteServerVideo(videoId: string): Promise<void> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/videos/${encodeURIComponent(videoId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: authorization,
    },
  });

  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed to remove video file from server storage.');
  }
}

export async function deleteServerClip(clipId: string): Promise<void> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: authorization,
    },
  });

  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed to delete clip file from server storage.');
  }
}

export interface TranscriptSegment {
  startTime: number;
  endTime: number;
  text: string;
}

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
}

export interface HighlightJobSnapshot {
  jobId: string;
  uid: string;
  sourceVideoId: string;
  stage: 'audio_extraction' | 'transcription' | 'highlight_detection' | 'clip_rendering';
  status: 'queued' | 'running' | 'completed' | 'failed';
  progress: number;
  errorMessage?: string;
  transcriptSegments: TranscriptSegment[];
  clips: GeneratedClipResult[];
  createdAt: number;
  updatedAt: number;
}

export async function processVideoHighlights(
  videoId: string,
  options?: { maxClips?: number; regenerate?: boolean; subtitleStyle?: SubtitleStyle }
): Promise<HighlightJobSnapshot> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/videos/${encodeURIComponent(videoId)}/process-highlights`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      maxClips: options?.maxClips ?? 5,
      regenerate: Boolean(options?.regenerate),
      subtitleStyle: options?.subtitleStyle ?? 'clean',
    }),
  });

  const data = (await res.json()) as HighlightJobSnapshot & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to start AI highlight detection job.');
  }
  return data;
}

export async function fetchHighlightJob(jobId: string): Promise<HighlightJobSnapshot> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
    headers: {
      Authorization: authorization,
    },
  });

  const data = (await res.json()) as HighlightJobSnapshot & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to fetch highlight job progress.');
  }
  return data;
}

export interface YouTubeChannelSummary {
  channelId: string;
  channelTitle: string;
  channelHandle?: string;
  thumbnailUrl?: string;
  subscriberCount?: number | null;
}

export interface YouTubeStatusResponse {
  configured: boolean;
  redirectUri: string;
  fastapiLocalRedirectUri?: string;
  connected: boolean;
  status: 'connected' | 'disconnected' | 'token_expired';
  channel: YouTubeChannelSummary | null;
  hasRefreshToken: boolean;
  expiresAt?: number | null;
  scope?: string;
}

export interface YouTubeAuthUrlResponse {
  authUrl: string;
  redirectUri: string;
  scopes: string[];
}

export async function fetchYouTubeStatus(): Promise<YouTubeStatusResponse> {
  const authorization = await getAuthHeader();
  const originParam =
    typeof window !== 'undefined' ? `?origin=${encodeURIComponent(window.location.origin)}` : '';
  const res = await fetch(`/api/youtube/status${originParam}`, {
    headers: { Authorization: authorization },
  });
  const data = (await res.json()) as YouTubeStatusResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to load YouTube connection status.');
  }
  return data;
}

export async function fetchYouTubeAuthUrl(): Promise<YouTubeAuthUrlResponse> {
  const authorization = await getAuthHeader();
  const originParam =
    typeof window !== 'undefined' ? `?origin=${encodeURIComponent(window.location.origin)}` : '';
  const res = await fetch(`/api/youtube/auth-url${originParam}`, {
    headers: { Authorization: authorization },
  });
  const data = (await res.json()) as YouTubeAuthUrlResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to initialize Google YouTube OAuth URL.');
  }
  return data;
}

export async function refreshYouTubeToken(): Promise<YouTubeStatusResponse> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/youtube/refresh', {
    method: 'POST',
    headers: { Authorization: authorization },
  });
  const data = (await res.json()) as YouTubeStatusResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to refresh YouTube access token.');
  }
  return data;
}

export async function disconnectYouTubeChannel(): Promise<void> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/youtube/disconnect', {
    method: 'POST',
    headers: { Authorization: authorization },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed to disconnect YouTube account.');
  }
}

export interface RenderClipRequest {
  sourceVideoId: string;
  startTime: number;
  endTime: number;
  framingMode: VerticalFramingMode;
  subtitleStyle: SubtitleStyle;
  burnSubtitles: boolean;
  captionText?: string;
  musicTrackId?: string;
  musicVolume?: number;
  thumbnailTimestamp?: number;
}

export interface RenderClipResponse {
  clipId: string;
  startTime: number;
  endTime: number;
  duration: number;
  framingMode: VerticalFramingMode;
  subtitleStyle: SubtitleStyle;
  hasSubtitles: boolean;
  hasMusic: boolean;
  filePath: string;
  thumbnailPath: string;
  mediaToken: string;
}

export async function renderClipWithEffects(
  clipId: string,
  payload: RenderClipRequest
): Promise<RenderClipResponse> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/render`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as RenderClipResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to render vertical clip.');
  }
  return data;
}

export interface CaptureThumbnailResponse {
  clipId: string;
  thumbnailPath: string;
  mediaToken: string;
  updatedAt: number;
}

export async function captureClipThumbnail(
  clipId: string,
  timestampSeconds: number
): Promise<CaptureThumbnailResponse> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/thumbnail`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ timestampSeconds }),
  });
  const data = (await res.json()) as CaptureThumbnailResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to capture frame thumbnail.');
  }
  return data;
}

export interface GeneratedYouTubeMetadata {
  title: string;
  description: string;
  hashtags: string[];
  keywords: string[];
}

export async function generateClipYouTubeMetadata(
  clipId: string,
  payload: {
    title: string;
    description?: string;
    reason?: string;
    transcriptSnippet?: string;
  }
): Promise<GeneratedYouTubeMetadata> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/metadata`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as GeneratedYouTubeMetadata & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to generate AI YouTube metadata.');
  }
  return data;
}

export interface UploadMusicResponse {
  trackId: string;
  filePath: string;
  duration: number;
  codec: string;
  mediaToken: string;
}

export async function uploadMusicTrackFile(file: File, trackId: string): Promise<UploadMusicResponse> {
  const authorization = await getAuthHeader();
  const formData = new FormData();
  formData.append('trackId', trackId);
  formData.append('track', file);

  const res = await fetch('/api/music/upload', {
    method: 'POST',
    headers: {
      Authorization: authorization,
    },
    body: formData,
  });

  const data = (await res.json()) as UploadMusicResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to upload background music track.');
  }
  return data;
}

export async function signMusicMediaAccess(trackId: string): Promise<string> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/media/sign', {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ trackId }),
  });

  const data = (await res.json()) as { mediaToken?: string; error?: string };
  if (!res.ok || !data.mediaToken) {
    throw new Error(data.error || 'Unable to authorize audio preview.');
  }
  return data.mediaToken;
}

export async function deleteServerMusicTrack(trackId: string): Promise<void> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/music/${encodeURIComponent(trackId)}`, {
    method: 'DELETE',
    headers: { Authorization: authorization },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed to delete music file from storage.');
  }
}

export interface PublishYouTubeResponse {
  youtubeVideoId: string;
  youtubeUrl: string;
  privacyStatus: YouTubePrivacyStatus;
}

export async function publishClipToYouTube(
  clipId: string,
  payload: {
    title: string;
    description: string;
    tags: string[];
    privacyStatus: YouTubePrivacyStatus;
    publishAtIso?: string;
  }
): Promise<PublishYouTubeResponse> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/clips/${encodeURIComponent(clipId)}/publish`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as PublishYouTubeResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to publish clip to YouTube.');
  }
  return data;
}

export interface ServerScheduleItem {
  scheduleId: string;
  uid: string;
  clipId: string;
  title: string;
  description: string;
  tags: string[];
  privacyStatus: YouTubePrivacyStatus;
  scheduledFor: string;
  timezone: string;
  status: 'scheduled' | 'publishing' | 'published' | 'paused' | 'cancelled' | 'failed';
  youtubeVideoId?: string;
  youtubeUrl?: string;
  errorMessage?: string;
  publishedAt?: string;
  updatedAt: string;
}

export interface ServerScheduleState {
  dailyLimit: number;
  autoPublishPaused: boolean;
  items: ServerScheduleItem[];
}

export async function fetchServerSchedules(): Promise<ServerScheduleState> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/schedules', {
    headers: { Authorization: authorization },
  });
  const data = (await res.json()) as ServerScheduleState & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to load server schedules.');
  }
  return data;
}

export async function upsertServerSchedule(payload: {
  scheduleId: string;
  clipId: string;
  title: string;
  description: string;
  tags: string[];
  privacyStatus: YouTubePrivacyStatus;
  scheduledFor: string;
  timezone: string;
}): Promise<ServerScheduleItem> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/schedules', {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as ServerScheduleItem & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to schedule clip on server.');
  }
  return data;
}

export async function updateServerScheduleSettings(payload: {
  dailyLimit?: number;
  autoPublishPaused?: boolean;
}): Promise<ServerScheduleState> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/schedules/settings', {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as ServerScheduleState & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to sync scheduler settings.');
  }
  return data;
}

export async function setServerScheduleStatus(
  scheduleId: string,
  status: 'scheduled' | 'paused' | 'cancelled'
): Promise<ServerScheduleItem> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}/status`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ status }),
  });
  const data = (await res.json()) as ServerScheduleItem & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to update schedule status.');
  }
  return data;
}

export async function deleteServerSchedule(scheduleId: string): Promise<void> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
    method: 'DELETE',
    headers: { Authorization: authorization },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || 'Failed to remove schedule from server.');
  }
}

export interface YouTubeChannelAnalyticsSummary {
  channelId: string;
  channelTitle: string;
  subscriberCount: number;
  viewCount: number;
  videoCount: number;
}

export interface YouTubeVideoAnalyticsItem {
  youtubeVideoId: string;
  title: string;
  publishedAt: string;
  thumbnailUrl?: string;
  privacyStatus: string;
  viewCount: number;
  likeCount: number;
  commentCount: number;
}

export interface YouTubeLiveAnalyticsResponse {
  channel: YouTubeChannelAnalyticsSummary | null;
  videos: YouTubeVideoAnalyticsItem[];
  fetchedAt: number;
}

export async function fetchYouTubeLiveAnalytics(
  videoIds: string[]
): Promise<YouTubeLiveAnalyticsResponse> {
  const authorization = await getAuthHeader();
  const queryParam = videoIds.length > 0 ? `?videoIds=${encodeURIComponent(videoIds.join(','))}` : '';
  const res = await fetch(`/api/youtube/analytics${queryParam}`, {
    headers: { Authorization: authorization },
  });
  const data = (await res.json()) as YouTubeLiveAnalyticsResponse & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to fetch live YouTube analytics.');
  }
  return data;
}

export async function fetchAutomationSettings(): Promise<AutomationSettings> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/automation/settings', {
    headers: { Authorization: authorization },
  });
  const data = (await res.json()) as AutomationSettings & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to fetch automation settings.');
  }
  return data;
}

export async function updateAutomationSettings(
  patch: Partial<AutomationSettings>
): Promise<AutomationSettings> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/automation/settings', {
    method: 'PUT',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(patch),
  });
  const data = (await res.json()) as AutomationSettings & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to save automation settings.');
  }
  return data;
}

export async function fetchAutomationJobs(): Promise<AutoPipelineJob[]> {
  const authorization = await getAuthHeader();
  const res = await fetch('/api/automation/jobs', {
    headers: { Authorization: authorization },
  });
  const data = (await res.json()) as { jobs?: AutoPipelineJob[]; error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to load automation pipeline status.');
  }
  return Array.isArray(data.jobs) ? data.jobs : [];
}

export async function startAutomationPipelineForVideo(
  videoId: string,
  originalName?: string
): Promise<AutoPipelineJob> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/automation/jobs/${encodeURIComponent(videoId)}/start`, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ originalName }),
  });
  const data = (await res.json()) as AutoPipelineJob & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to start autonomous pipeline.');
  }
  return data;
}

export async function retryAutomationPipelineJob(jobId: string): Promise<AutoPipelineJob> {
  const authorization = await getAuthHeader();
  const res = await fetch(`/api/automation/jobs/${encodeURIComponent(jobId)}/retry`, {
    method: 'POST',
    headers: { Authorization: authorization },
  });
  const data = (await res.json()) as AutoPipelineJob & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || 'Failed to retry automation pipeline job.');
  }
  return data;
}



