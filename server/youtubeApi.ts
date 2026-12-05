import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { getValidYouTubeAccessToken } from './youtubeOAuth.ts';

const YOUTUBE_RESUMABLE_UPLOAD_URL =
  'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status';
const YOUTUBE_THUMBNAIL_UPLOAD_URL =
  'https://www.googleapis.com/upload/youtube/v3/thumbnails/set';
const YOUTUBE_CHANNELS_API = 'https://www.googleapis.com/youtube/v3/channels';
const YOUTUBE_VIDEOS_API = 'https://www.googleapis.com/youtube/v3/videos';

export type YouTubePrivacyStatus = 'private' | 'unlisted' | 'public';

export interface YouTubeUploadResult {
  youtubeVideoId: string;
  watchUrl: string;
  studioUrl: string;
  privacyStatus: YouTubePrivacyStatus;
  publishAt?: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function parseJsonSafe<T>(resp: globalThis.Response, fallbackLabel: string): Promise<T> {
  const raw = await resp.text();
  try {
    return JSON.parse(raw) as T;
  } catch {
    const snippet = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error(`${fallbackLabel} (HTTP ${resp.status}): ${snippet || 'Non-JSON response.'}`);
  }
}

export async function uploadClipToYouTubeResumable(input: {
  uid: string;
  clipFilePath: string;
  thumbnailPath?: string | null;
  title: string;
  description: string;
  tags: string[];
  privacyStatus?: YouTubePrivacyStatus;
  publishAtIso?: string;
}): Promise<YouTubeUploadResult> {
  if (!fs.existsSync(input.clipFilePath)) {
    throw new Error('Rendered MP4 clip file not found on server storage.');
  }

  const { accessToken } = await getValidYouTubeAccessToken(input.uid);
  const stat = await fsp.stat(input.clipFilePath);
  const fileSize = stat.size;
  if (fileSize <= 0) {
    throw new Error('Rendered clip file is empty.');
  }

  const effectivePrivacy: YouTubePrivacyStatus = input.publishAtIso
    ? 'private'
    : input.privacyStatus ?? 'private';

  const metadataPayload = {
    snippet: {
      title: input.title.trim().slice(0, 100) || 'CLIPFORGE AI Short',
      description: input.description.trim().slice(0, 4900),
      tags: input.tags.map((t) => t.replace(/^#/, '').trim()).filter(Boolean).slice(0, 20),
      categoryId: '22',
    },
    status: {
      privacyStatus: effectivePrivacy,
      ...(input.publishAtIso ? { publishAt: input.publishAtIso } : {}),
      selfDeclaredMadeForKids: false,
    },
  };

  // Step 1: Initialize resumable upload session
  const initResp = await fetch(YOUTUBE_RESUMABLE_UPLOAD_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(fileSize),
      'X-Upload-Content-Type': 'video/mp4',
    },
    body: JSON.stringify(metadataPayload),
  });

  if (!initResp.ok) {
    const errText = await initResp.text();
    throw new Error(`YouTube resumable upload initialization failed (${initResp.status}): ${errText.slice(0, 300)}`);
  }

  const uploadLocation = initResp.headers.get('location');
  if (!uploadLocation) {
    throw new Error('YouTube did not return a resumable upload session URL.');
  }

  // Step 2: Upload MP4 in 4 MiB chunks (low RAM footprint) with exponential backoff on transient chunk failures
  const chunkSize = 4 * 1024 * 1024;
  const fh = await fsp.open(input.clipFilePath, 'r');
  let offset = 0;
  let uploadedVideoJson: { id?: string; status?: { privacyStatus?: string } } | null = null;

  try {
    while (offset < fileSize) {
      const length = Math.min(chunkSize, fileSize - offset);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await fh.read(buffer, 0, length, offset);
      if (bytesRead <= 0) break;

      const slice = bytesRead === length ? buffer : buffer.subarray(0, bytesRead);
      const endByte = offset + bytesRead - 1;

      let chunkResp: globalThis.Response | null = null;
      let lastNetErr: unknown = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          chunkResp = await fetch(uploadLocation, {
            method: 'PUT',
            headers: {
              'Content-Length': String(bytesRead),
              'Content-Type': 'video/mp4',
              'Content-Range': `bytes ${offset}-${endByte}/${fileSize}`,
            },
            body: slice,
          });
          if (chunkResp.status === 308 || chunkResp.ok || !isTransientStatus(chunkResp.status)) {
            break;
          }
        } catch (netErr) {
          lastNetErr = netErr;
        }
        if (attempt < 3) {
          await sleep(1000 * Math.pow(2, attempt - 1));
        }
      }

      if (!chunkResp) {
        throw lastNetErr instanceof Error ? lastNetErr : new Error('Network failure during YouTube chunk upload.');
      }

      if (chunkResp.status === 308) {
        offset += bytesRead;
        continue;
      }

      if (chunkResp.ok) {
        uploadedVideoJson = await parseJsonSafe<{ id?: string }>(
          chunkResp,
          'YouTube upload completion returned invalid JSON'
        );
        offset += bytesRead;
        break;
      }

      const chunkErr = await chunkResp.text();
      throw new Error(`YouTube upload chunk failed (${chunkResp.status}): ${chunkErr.slice(0, 300)}`);
    }
  } finally {
    await fh.close();
  }

  const youtubeVideoId = uploadedVideoJson?.id;
  if (!youtubeVideoId) {
    throw new Error('YouTube upload completed without returning a video ID.');
  }

  // Step 3: Optional custom thumbnail upload (best effort — unverified channels may skip)
  if (input.thumbnailPath && fs.existsSync(input.thumbnailPath)) {
    try {
      const thumbBytes = await fsp.readFile(input.thumbnailPath);
      await fetch(`${YOUTUBE_THUMBNAIL_UPLOAD_URL}?videoId=${encodeURIComponent(youtubeVideoId)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'image/jpeg',
        },
        body: thumbBytes,
      });
    } catch {
      // Custom thumbnails require YouTube phone verification; video upload itself already succeeded
    }
  }

  return {
    youtubeVideoId,
    watchUrl: `https://youtube.com/shorts/${youtubeVideoId}`,
    studioUrl: `https://studio.youtube.com/video/${youtubeVideoId}/edit`,
    privacyStatus: effectivePrivacy,
    ...(input.publishAtIso ? { publishAt: input.publishAtIso } : {}),
  };
}

export interface LiveYouTubeVideoStats {
  youtubeVideoId: string;
  title: string;
  publishedAt: string;
  thumbnailUrl: string;
  privacyStatus: string;
  viewCount: number;
  likeCount: number;
  commentCount: number;
}

export interface LiveYouTubeAnalyticsSnapshot {
  connected: boolean;
  channelTitle: string;
  channelId: string;
  subscriberCount: number | null;
  channelViewCount: number | null;
  channelVideoCount: number | null;
  videos: LiveYouTubeVideoStats[];
  syncedAt: string;
}

export async function fetchYouTubeChannelAnalytics(
  uid: string,
  videoIds: string[]
): Promise<LiveYouTubeAnalyticsSnapshot> {
  const { accessToken, channelId, channelTitle } = await getValidYouTubeAccessToken(uid);

  const channelResp = await fetch(
    `${YOUTUBE_CHANNELS_API}?part=snippet,statistics&mine=true`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );

  const channelData = await parseJsonSafe<{
    items?: Array<{
      id?: string;
      snippet?: { title?: string };
      statistics?: {
        subscriberCount?: string;
        hiddenSubscriberCount?: boolean;
        viewCount?: string;
        videoCount?: string;
      };
    }>;
    error?: { message?: string };
  }>(channelResp, 'Unable to fetch YouTube channel statistics');

  if (!channelResp.ok) {
    throw new Error(channelData.error?.message || 'Unable to fetch YouTube channel statistics.');
  }

  const ch = channelData.items?.[0];
  const uniqueIds = Array.from(new Set(videoIds.map((id) => id.trim()).filter(Boolean))).slice(0, 50);

  const videos: LiveYouTubeVideoStats[] = [];
  if (uniqueIds.length > 0) {
    const videosResp = await fetch(
      `${YOUTUBE_VIDEOS_API}?part=snippet,statistics,status&id=${encodeURIComponent(uniqueIds.join(','))}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const videosData = videosResp.ok
      ? await parseJsonSafe<{
          items?: Array<{
            id?: string;
            snippet?: {
              title?: string;
              publishedAt?: string;
              thumbnails?: { medium?: { url?: string }; default?: { url?: string } };
            };
            status?: { privacyStatus?: string };
            statistics?: { viewCount?: string; likeCount?: string; commentCount?: string };
          }>;
        }>(videosResp, 'Unable to parse YouTube video analytics').catch(() => ({ items: [] }))
      : { items: [] };

    if (videosResp.ok && videosData.items) {
      for (const item of videosData.items) {
        if (!item.id) continue;
        videos.push({
          youtubeVideoId: item.id,
          title: item.snippet?.title || 'YouTube Short',
          publishedAt: item.snippet?.publishedAt || '',
          thumbnailUrl:
            item.snippet?.thumbnails?.medium?.url || item.snippet?.thumbnails?.default?.url || '',
          privacyStatus: item.status?.privacyStatus || 'private',
          viewCount: Number(item.statistics?.viewCount || 0),
          likeCount: Number(item.statistics?.likeCount || 0),
          commentCount: Number(item.statistics?.commentCount || 0),
        });
      }
    }
  }

  return {
    connected: true,
    channelTitle: ch?.snippet?.title || channelTitle,
    channelId: ch?.id || channelId,
    subscriberCount:
      ch?.statistics && !ch.statistics.hiddenSubscriberCount && ch.statistics.subscriberCount
        ? Number(ch.statistics.subscriberCount)
        : null,
    channelViewCount: ch?.statistics?.viewCount ? Number(ch.statistics.viewCount) : null,
    channelVideoCount: ch?.statistics?.videoCount ? Number(ch.statistics.videoCount) : null,
    videos,
    syncedAt: new Date().toISOString(),
  };
}
