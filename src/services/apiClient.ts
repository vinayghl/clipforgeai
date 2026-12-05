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

const CHUNK_UPLOAD_THRESHOLD_BYTES = 8 * 1024 * 1024;
const CHUNK_SIZE_BYTES = 8 * 1024 * 1024;

async function getAuthHeader(forceRefresh = false): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('You must be signed in to perform this action.');
  }
  const token = await user.getIdToken(forceRefresh);
  return `Bearer ${token}`;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function summarizeNonJsonBody(rawText: string, status: number, fallbackError: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return status === 429
      ? 'Rate limit exceeded (429). Please wait a few seconds and try again.'
      : `${fallbackError} (HTTP ${status})`;
  }
  if (status === 429 || /rate\s*exceeded|too many requests/i.test(trimmed)) {
    return 'Server rate limit reached (429). Please wait a few seconds and try again.';
  }
  const stripped = trimmed
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const snippet = (stripped || trimmed).slice(0, 160);
  return `${fallbackError} (HTTP ${status}): ${snippet}`;
}

async function parseJsonSafe<T>(res: Response, fallbackError: string): Promise<T & { error?: string }> {
  const rawText = await res.text();
  const trimmed = rawText.trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed) as T & { error?: string };
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    } catch {
      // Non-JSON response body (e.g., plain text "Rate exceeded." or HTML proxy error)
    }
  }
  throw new Error(summarizeNonJsonBody(rawText, res.status, fallbackError));
}

function parseRetryAfterMs(headerVal: string | null, attempt: number): number {
  if (headerVal) {
    const asSeconds = Number(headerVal);
    if (Number.isFinite(asSeconds) && asSeconds > 0) {
      return Math.min(10_000, Math.max(500, asSeconds * 1000));
    }
  }
  const base = 750 * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * 350);
  return Math.min(8000, base + jitter);
}

async function fetchJsonSafe<T>(
  url: string,
  init: RequestInit,
  fallbackError: string,
  options?: { retryOn429?: boolean; maxRetries?: number }
): Promise<T> {
  const retryOn429 = options?.retryOn429 ?? false;
  const maxRetries = retryOn429 ? (options?.maxRetries ?? 2) : 0;

  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const res = await fetch(url, init);
    if ((res.status === 429 || res.status === 502 || res.status === 503 || res.status === 504) && attempt < maxRetries) {
      await res.text().catch(() => '');
      await waitMs(parseRetryAfterMs(res.headers.get('Retry-After'), attempt));
      continue;
    }

    try {
      const data = await parseJsonSafe<T>(res, fallbackError);
      if (!res.ok) {
        throw new Error(data.error || `${fallbackError} (HTTP ${res.status})`);
      }
      return data;
    } catch (err) {
      lastError = err;
      throw err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error(fallbackError);
}

async function fetchExpectOkSafe(url: string, init: RequestInit, fallbackError: string): Promise<void> {
  const res = await fetch(url, init);
  if (res.ok) return;
  const data = await parseJsonSafe<{ error?: string }>(res, fallbackError).catch((err) => {
    throw err;
  });
  throw new Error(data.error || `${fallbackError} (HTTP ${res.status})`);
}

export async function fetchServerHealth(): Promise<ServerHealthResponse> {
  return fetchJsonSafe<ServerHealthResponse>(
    '/api/health',
    {},
    'Backend server health check failed.',
    { retryOn429: true, maxRetries: 2 }
  );
}

export interface UploadTaskHandle {
  promise: Promise<UploadVideoResponse>;
  abort: () => void;
}

function uploadSingleChunk(
  uploadId: string,
  chunkIndex: number,
  chunkBlob: Blob,
  authorization: string,
  onChunkBytes: (loadedInChunk: number) => void,
  registerXhr: (xhr: XMLHttpRequest | null) => void
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    registerXhr(xhr);
    xhr.open('PUT', `/api/videos/upload/chunk/${encodeURIComponent(uploadId)}?index=${chunkIndex}`);
    xhr.setRequestHeader('Authorization', authorization);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onChunkBytes(Math.min(chunkBlob.size, event.loaded));
      }
    };

    xhr.onload = () => {
      registerXhr(null);
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve();
        return;
      }
      let serverErr = '';
      try {
        const parsed = JSON.parse(xhr.responseText || '{}') as { error?: string };
        serverErr = parsed.error || '';
      } catch {
        serverErr = summarizeNonJsonBody(
          xhr.responseText || '',
          xhr.status,
          'Chunk upload failed'
        );
      }
      const err = new Error(serverErr || `Chunk upload failed with status ${xhr.status}.`) as Error & {
        status?: number;
      };
      err.status = xhr.status;
      reject(err);
    };

    xhr.onerror = () => {
      registerXhr(null);
      const err = new Error('Network error while uploading video chunk.') as Error & { status?: number };
      err.status = 0;
      reject(err);
    };

    xhr.onabort = () => {
      registerXhr(null);
      reject(new DOMException('Upload cancelled by user.', 'AbortError'));
    };

    xhr.send(chunkBlob);
  });
}

export function uploadVideoWithProgress(
  file: File,
  videoId: string,
  onProgress: (loadedBytes: number, totalBytes: number, percent: number) => void,
  options?: { autoStart?: boolean }
): UploadTaskHandle {
  // Small files upload in a single request
  if (file.size <= CHUNK_UPLOAD_THRESHOLD_BYTES) {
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
            reject(new Error(summarizeNonJsonBody(xhr.responseText || '', xhr.status, 'Upload failed')));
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

  // Large files upload in 8 MB binary chunks to stay safely below reverse-proxy body limits
  let aborted = false;
  let activeXhr: XMLHttpRequest | null = null;
  let activeUploadId = '';
  const abortController = new AbortController();

  const cleanupRemoteSession = async (uploadIdToDelete: string) => {
    if (!uploadIdToDelete) return;
    try {
      const authHeader = await getAuthHeader();
      await fetch(`/api/videos/upload/${encodeURIComponent(uploadIdToDelete)}`, {
        method: 'DELETE',
        headers: { Authorization: authHeader },
      });
    } catch {
      // Server periodic cleanup also removes stale chunk sessions
    }
  };

  const promise = (async () => {
    const totalChunks = Math.ceil(file.size / CHUNK_SIZE_BYTES);
    let authorization = await getAuthHeader();

    const initPayload = await fetchJsonSafe<{ uploadId?: string }>(
      '/api/videos/upload/init',
      {
        method: 'POST',
        signal: abortController.signal,
        headers: {
          Authorization: authorization,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          videoId,
          filename: file.name,
          mimeType: file.type || 'application/octet-stream',
          fileSize: file.size,
          chunkSize: CHUNK_SIZE_BYTES,
          totalChunks,
          autoStart: options?.autoStart !== false,
        }),
      },
      'Failed to initialize chunked upload.',
      { retryOn429: true, maxRetries: 2 }
    );
    if (!initPayload.uploadId) {
      throw new Error('Failed to initialize chunked upload.');
    }

    activeUploadId = initPayload.uploadId;
    let highestReportedBytes = 0;

    try {
      for (let index = 0; index < totalChunks; index += 1) {
        if (aborted) {
          throw new DOMException('Upload cancelled by user.', 'AbortError');
        }

        if (index > 0 && index % 20 === 0) {
          authorization = await getAuthHeader(false);
        }

        const start = index * CHUNK_SIZE_BYTES;
        const end = Math.min(file.size, start + CHUNK_SIZE_BYTES);
        const chunkBlob = file.slice(start, end);

        let chunkSucceeded = false;
        let lastChunkErr: unknown = null;

        for (let attempt = 1; attempt <= 3; attempt += 1) {
          if (aborted) {
            throw new DOMException('Upload cancelled by user.', 'AbortError');
          }

          try {
            await uploadSingleChunk(
              activeUploadId,
              index,
              chunkBlob,
              authorization,
              (loadedInChunk) => {
                const totalLoaded = Math.max(highestReportedBytes, start + loadedInChunk);
                highestReportedBytes = totalLoaded;
                const percent = Math.min(99, Math.round((totalLoaded / file.size) * 100));
                onProgress(totalLoaded, file.size, percent);
              },
              (xhr) => {
                activeXhr = xhr;
              }
            );
            chunkSucceeded = true;
            break;
          } catch (chunkErr) {
            if (chunkErr instanceof DOMException && chunkErr.name === 'AbortError') {
              throw chunkErr;
            }
            lastChunkErr = chunkErr;
            const status = (chunkErr as { status?: number })?.status ?? -1;
            if (status === 401 && attempt < 3) {
              authorization = await getAuthHeader(true);
            } else if ((status === 0 || status === 429 || status >= 500) && attempt < 3) {
              await waitMs(1000 * attempt);
            } else {
              throw chunkErr;
            }
          }
        }

        if (!chunkSucceeded) {
          throw lastChunkErr instanceof Error ? lastChunkErr : new Error('Chunk upload failed.');
        }

        highestReportedBytes = Math.max(highestReportedBytes, end);
        const committedPct = Math.min(99, Math.round((end / file.size) * 100));
        onProgress(end, file.size, committedPct);
      }

      if (aborted) {
        throw new DOMException('Upload cancelled by user.', 'AbortError');
      }

      authorization = await getAuthHeader();
      const completePayload = await fetchJsonSafe<UploadVideoResponse>(
        `/api/videos/upload/complete/${encodeURIComponent(activeUploadId)}`,
        {
          method: 'POST',
          signal: abortController.signal,
          headers: {
            Authorization: authorization,
            'Content-Type': 'application/json',
          },
        },
        'Failed to finalize upload.',
        { retryOn429: true, maxRetries: 2 }
      );
      if (!completePayload.videoId) {
        throw new Error('Failed to finalize upload.');
      }

      onProgress(file.size, file.size, 100);
      activeUploadId = '';
      return completePayload;
    } catch (err) {
      if (activeUploadId) {
        const toClean = activeUploadId;
        activeUploadId = '';
        void cleanupRemoteSession(toClean);
      }
      throw err;
    }
  })();

  return {
    promise,
    abort: () => {
      aborted = true;
      abortController.abort();
      activeXhr?.abort();
      if (activeUploadId) {
        const toClean = activeUploadId;
        activeUploadId = '';
        void cleanupRemoteSession(toClean);
      }
    },
  };
}

export async function inspectUploadedVideo(videoId: string): Promise<InspectVideoResponse> {
  const authorization = await getAuthHeader();
  return fetchJsonSafe<InspectVideoResponse>(
    `/api/videos/${encodeURIComponent(videoId)}/inspect`,
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
    },
    'Failed to inspect video metadata.',
    { retryOn429: true, maxRetries: 2 }
  );
}

export async function signMediaAccess(videoId: string): Promise<string> {
  const authorization = await getAuthHeader();
  const data = await fetchJsonSafe<{ mediaToken?: string }>(
    '/api/media/sign',
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ videoId }),
    },
    'Unable to authorize video playback.',
    { retryOn429: true, maxRetries: 2 }
  );
  if (!data.mediaToken) {
    throw new Error('Unable to authorize video playback.');
  }
  return data.mediaToken;
}

export async function signClipMediaAccess(clipId: string): Promise<string> {
  const authorization = await getAuthHeader();
  const data = await fetchJsonSafe<{ mediaToken?: string }>(
    '/api/media/sign',
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ clipId }),
    },
    'Unable to authorize clip playback.',
    { retryOn429: true, maxRetries: 2 }
  );
  if (!data.mediaToken) {
    throw new Error('Unable to authorize clip playback.');
  }
  return data.mediaToken;
}

export async function signMediaAccessBatch(payload: {
  videoIds?: string[];
  clipIds?: string[];
  trackIds?: string[];
}): Promise<Record<string, string>> {
  const authorization = await getAuthHeader();
  const data = await fetchJsonSafe<{ tokens?: Record<string, string> }>(
    '/api/media/sign-batch',
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
    'Unable to authorize media playback.',
    { retryOn429: true, maxRetries: 2 }
  );
  return data.tokens && typeof data.tokens === 'object' ? data.tokens : {};
}

export async function deleteServerVideo(videoId: string): Promise<void> {
  const authorization = await getAuthHeader();
  await fetchExpectOkSafe(
    `/api/videos/${encodeURIComponent(videoId)}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: authorization,
      },
    },
    'Failed to remove video file from server storage.'
  );
}

export async function deleteServerClip(clipId: string): Promise<void> {
  const authorization = await getAuthHeader();
  await fetchExpectOkSafe(
    `/api/clips/${encodeURIComponent(clipId)}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: authorization,
      },
    },
    'Failed to delete clip file from server storage.'
  );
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
  return fetchJsonSafe<HighlightJobSnapshot>(
    `/api/videos/${encodeURIComponent(videoId)}/process-highlights`,
    {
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
    },
    'Failed to start AI highlight detection job.'
  );
}

export async function fetchHighlightJob(jobId: string): Promise<HighlightJobSnapshot> {
  const authorization = await getAuthHeader();
  return fetchJsonSafe<HighlightJobSnapshot>(
    `/api/jobs/${encodeURIComponent(jobId)}`,
    {
      headers: {
        Authorization: authorization,
      },
    },
    'Failed to fetch highlight job progress.',
    { retryOn429: true, maxRetries: 2 }
  );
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
  return fetchJsonSafe<YouTubeStatusResponse>(
    `/api/youtube/status${originParam}`,
    { headers: { Authorization: authorization } },
    'Failed to load YouTube connection status.',
    { retryOn429: true, maxRetries: 2 }
  );
}

export async function fetchYouTubeAuthUrl(): Promise<YouTubeAuthUrlResponse> {
  const authorization = await getAuthHeader();
  const originParam =
    typeof window !== 'undefined' ? `?origin=${encodeURIComponent(window.location.origin)}` : '';
  return fetchJsonSafe<YouTubeAuthUrlResponse>(
    `/api/youtube/auth-url${originParam}`,
    { headers: { Authorization: authorization } },
    'Failed to initialize Google YouTube OAuth URL.',
    { retryOn429: true, maxRetries: 1 }
  );
}

export async function refreshYouTubeToken(): Promise<YouTubeStatusResponse> {
  const authorization = await getAuthHeader();
  return fetchJsonSafe<YouTubeStatusResponse>(
    '/api/youtube/refresh',
    {
      method: 'POST',
      headers: { Authorization: authorization },
    },
    'Failed to refresh YouTube access token.'
  );
}

export async function disconnectYouTubeChannel(): Promise<void> {
  const authorization = await getAuthHeader();
  await fetchExpectOkSafe(
    '/api/youtube/disconnect',
    {
      method: 'POST',
      headers: { Authorization: authorization },
    },
    'Failed to disconnect YouTube account.'
  );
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
  return fetchJsonSafe<RenderClipResponse>(
    `/api/clips/${encodeURIComponent(clipId)}/render`,
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
    'Failed to render vertical clip.'
  );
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
  return fetchJsonSafe<CaptureThumbnailResponse>(
    `/api/clips/${encodeURIComponent(clipId)}/thumbnail`,
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ timestampSeconds }),
    },
    'Failed to capture frame thumbnail.'
  );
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
  return fetchJsonSafe<GeneratedYouTubeMetadata>(
    `/api/clips/${encodeURIComponent(clipId)}/metadata`,
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
    'Failed to generate AI YouTube metadata.',
    { retryOn429: true, maxRetries: 1 }
  );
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

  return fetchJsonSafe<UploadMusicResponse>(
    '/api/music/upload',
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
      },
      body: formData,
    },
    'Failed to upload background music track.'
  );
}

export async function signMusicMediaAccess(trackId: string): Promise<string> {
  const authorization = await getAuthHeader();
  const data = await fetchJsonSafe<{ mediaToken?: string }>(
    '/api/media/sign',
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ trackId }),
    },
    'Unable to authorize audio preview.',
    { retryOn429: true, maxRetries: 2 }
  );
  if (!data.mediaToken) {
    throw new Error('Unable to authorize audio preview.');
  }
  return data.mediaToken;
}

export async function deleteServerMusicTrack(trackId: string): Promise<void> {
  const authorization = await getAuthHeader();
  await fetchExpectOkSafe(
    `/api/music/${encodeURIComponent(trackId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: authorization },
    },
    'Failed to delete music file from storage.'
  );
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
  return fetchJsonSafe<PublishYouTubeResponse>(
    `/api/clips/${encodeURIComponent(clipId)}/publish`,
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
    'Failed to publish clip to YouTube.'
  );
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
  return fetchJsonSafe<ServerScheduleState>(
    '/api/schedules',
    { headers: { Authorization: authorization } },
    'Failed to load server schedules.',
    { retryOn429: true, maxRetries: 2 }
  );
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
  return fetchJsonSafe<ServerScheduleItem>(
    '/api/schedules',
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
    'Failed to schedule clip on server.'
  );
}

export async function updateServerScheduleSettings(payload: {
  dailyLimit?: number;
  autoPublishPaused?: boolean;
}): Promise<ServerScheduleState> {
  const authorization = await getAuthHeader();
  return fetchJsonSafe<ServerScheduleState>(
    '/api/schedules/settings',
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
    'Failed to sync scheduler settings.'
  );
}

export async function setServerScheduleStatus(
  scheduleId: string,
  status: 'scheduled' | 'paused' | 'cancelled'
): Promise<ServerScheduleItem> {
  const authorization = await getAuthHeader();
  return fetchJsonSafe<ServerScheduleItem>(
    `/api/schedules/${encodeURIComponent(scheduleId)}/status`,
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status }),
    },
    'Failed to update schedule status.'
  );
}

export async function deleteServerSchedule(scheduleId: string): Promise<void> {
  const authorization = await getAuthHeader();
  await fetchExpectOkSafe(
    `/api/schedules/${encodeURIComponent(scheduleId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: authorization },
    },
    'Failed to remove schedule from server.'
  );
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
  syncedAt?: string;
}

interface RawYouTubeAnalyticsPayload {
  channel?: YouTubeChannelAnalyticsSummary | null;
  channelId?: string;
  channelTitle?: string;
  subscriberCount?: number | null;
  channelViewCount?: number | null;
  channelVideoCount?: number | null;
  videos?: YouTubeVideoAnalyticsItem[];
  fetchedAt?: number;
  syncedAt?: string;
  error?: string;
}

export async function fetchYouTubeLiveAnalytics(
  videoIds: string[]
): Promise<YouTubeLiveAnalyticsResponse> {
  const authorization = await getAuthHeader();
  const queryParam = videoIds.length > 0 ? `?videoIds=${encodeURIComponent(videoIds.join(','))}` : '';
  const data = await fetchJsonSafe<RawYouTubeAnalyticsPayload>(
    `/api/youtube/analytics${queryParam}`,
    { headers: { Authorization: authorization } },
    'Failed to fetch live YouTube analytics.',
    { retryOn429: true, maxRetries: 2 }
  );

  const parsedSyncedMs = data.syncedAt ? Date.parse(data.syncedAt) : NaN;
  const fetchedAt =
    typeof data.fetchedAt === 'number' && Number.isFinite(data.fetchedAt)
      ? data.fetchedAt
      : Number.isFinite(parsedSyncedMs)
        ? parsedSyncedMs
        : Date.now();

  const channel: YouTubeChannelAnalyticsSummary | null =
    data.channel ??
    (data.channelId || data.channelTitle
      ? {
          channelId: data.channelId || '',
          channelTitle: data.channelTitle || 'YouTube Channel',
          subscriberCount: Number(data.subscriberCount ?? 0),
          viewCount: Number(data.channelViewCount ?? 0),
          videoCount: Number(data.channelVideoCount ?? 0),
        }
      : null);

  return {
    channel,
    videos: Array.isArray(data.videos) ? data.videos : [],
    fetchedAt,
    syncedAt: typeof data.syncedAt === 'string' ? data.syncedAt : new Date(fetchedAt).toISOString(),
  };
}

export async function fetchAutomationSettings(): Promise<AutomationSettings> {
  const authorization = await getAuthHeader();
  return fetchJsonSafe<AutomationSettings>(
    '/api/automation/settings',
    { headers: { Authorization: authorization } },
    'Failed to fetch automation settings.',
    { retryOn429: true, maxRetries: 2 }
  );
}

export async function updateAutomationSettings(
  patch: Partial<AutomationSettings>
): Promise<AutomationSettings> {
  const authorization = await getAuthHeader();
  return fetchJsonSafe<AutomationSettings>(
    '/api/automation/settings',
    {
      method: 'PUT',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(patch),
    },
    'Failed to save automation settings.'
  );
}

export async function fetchAutomationJobs(): Promise<AutoPipelineJob[]> {
  const authorization = await getAuthHeader();
  const data = await fetchJsonSafe<{ jobs?: AutoPipelineJob[] }>(
    '/api/automation/jobs',
    { headers: { Authorization: authorization } },
    'Failed to load automation pipeline status.',
    { retryOn429: true, maxRetries: 2 }
  );
  return Array.isArray(data.jobs) ? data.jobs : [];
}

export async function startAutomationPipelineForVideo(
  videoId: string,
  originalName?: string
): Promise<AutoPipelineJob> {
  const authorization = await getAuthHeader();
  return fetchJsonSafe<AutoPipelineJob>(
    `/api/automation/jobs/${encodeURIComponent(videoId)}/start`,
    {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ originalName }),
    },
    'Failed to start autonomous pipeline.'
  );
}

export async function retryAutomationPipelineJob(jobId: string): Promise<AutoPipelineJob> {
  const authorization = await getAuthHeader();
  return fetchJsonSafe<AutoPipelineJob>(
    `/api/automation/jobs/${encodeURIComponent(jobId)}/retry`,
    {
      method: 'POST',
      headers: { Authorization: authorization },
    },
    'Failed to retry automation pipeline job.'
  );
}



