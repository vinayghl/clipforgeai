import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isValidId } from './auth.ts';
import {
  findDuplicatePublishedClip,
  getAutomationSettings,
  recordPublishedClip,
} from './publishGuard.ts';
import type { StorageProvider } from './storage.ts';
import { uploadClipToYouTubeResumable, type YouTubePrivacyStatus } from './youtubeApi.ts';

export type ServerScheduleStatus =
  | 'scheduled'
  | 'publishing'
  | 'published'
  | 'paused'
  | 'cancelled'
  | 'failed';

export interface ServerScheduleItem {
  scheduleId: string;
  uid: string;
  clipId: string;
  sourceKey?: string;
  autoJobId?: string;
  title: string;
  description: string;
  tags: string[];
  privacyStatus: YouTubePrivacyStatus;
  scheduledFor: string;
  timezone: string;
  status: ServerScheduleStatus;
  retryCount?: number;
  youtubeVideoId?: string;
  watchUrl?: string;
  errorMessage?: string;
  updatedAt: string;
}

interface UserScheduleState {
  uid: string;
  dailyLimit: number;
  autoPublishPaused: boolean;
  items: ServerScheduleItem[];
}

export type ScheduleCompletionListener = (item: ServerScheduleItem) => Promise<void> | void;

const SCHEDULE_DIR = path.resolve(process.cwd(), './data/schedules');
let schedulerTimer: NodeJS.Timeout | null = null;
let tickInFlight = false;
let completionListener: ScheduleCompletionListener | null = null;

export function setScheduleCompletionListener(listener: ScheduleCompletionListener): void {
  completionListener = listener;
}

function getUserScheduleFile(uid: string): string {
  if (!isValidId(uid)) {
    throw new Error('Invalid uid.');
  }
  const resolved = path.resolve(SCHEDULE_DIR, `${uid}.json`);
  if (!resolved.startsWith(SCHEDULE_DIR + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  return resolved;
}

async function readUserScheduleState(uid: string): Promise<UserScheduleState> {
  const filePath = getUserScheduleFile(uid);
  if (!fs.existsSync(filePath)) {
    return {
      uid,
      dailyLimit: 5,
      autoPublishPaused: false,
      items: [],
    };
  }
  const raw = await fsp.readFile(filePath, 'utf8');
  return JSON.parse(raw) as UserScheduleState;
}

async function writeUserScheduleState(state: UserScheduleState): Promise<void> {
  await fsp.mkdir(SCHEDULE_DIR, { recursive: true });
  const filePath = getUserScheduleFile(state.uid);
  await fsp.writeFile(filePath, JSON.stringify(state, null, 2), 'utf8');
}

export async function listUserSchedules(uid: string): Promise<UserScheduleState> {
  return readUserScheduleState(uid);
}

export async function updateUserScheduleSettings(
  uid: string,
  settings: { dailyLimit?: number; autoPublishPaused?: boolean }
): Promise<UserScheduleState> {
  const state = await readUserScheduleState(uid);
  if (typeof settings.dailyLimit === 'number' && Number.isFinite(settings.dailyLimit)) {
    state.dailyLimit = Math.min(25, Math.max(1, Math.round(settings.dailyLimit)));
  }
  if (typeof settings.autoPublishPaused === 'boolean') {
    state.autoPublishPaused = settings.autoPublishPaused;
  }
  await writeUserScheduleState(state);
  return state;
}

export async function upsertServerScheduleItem(item: ServerScheduleItem): Promise<ServerScheduleItem> {
  if (!isValidId(item.scheduleId) || !isValidId(item.clipId) || !isValidId(item.uid)) {
    throw new Error('Invalid schedule identifiers.');
  }
  const state = await readUserScheduleState(item.uid);
  const existingIdx = state.items.findIndex((x) => x.scheduleId === item.scheduleId);
  if (existingIdx >= 0) {
    state.items[existingIdx] = item;
  } else {
    state.items.unshift(item);
  }
  await writeUserScheduleState(state);
  return item;
}

export async function updateServerScheduleStatus(
  uid: string,
  scheduleId: string,
  status: ServerScheduleStatus
): Promise<ServerScheduleItem> {
  const state = await readUserScheduleState(uid);
  const entry = state.items.find((x) => x.scheduleId === scheduleId);
  if (!entry) {
    throw new Error('Schedule item not found.');
  }
  if (entry.status === 'published') {
    throw new Error('Published schedule entries cannot be modified.');
  }
  entry.status = status;
  entry.errorMessage = status === 'scheduled' ? '' : entry.errorMessage;
  entry.updatedAt = new Date().toISOString();
  await writeUserScheduleState(state);
  return entry;
}

export async function deleteServerScheduleItem(uid: string, scheduleId: string): Promise<void> {
  const state = await readUserScheduleState(uid);
  state.items = state.items.filter((x) => x.scheduleId !== scheduleId);
  await writeUserScheduleState(state);
}

function countPublishedToday(items: ServerScheduleItem[], nowMs: number): number {
  const dayStart = new Date(nowMs);
  dayStart.setUTCHours(0, 0, 0, 0);
  const startMs = dayStart.getTime();
  return items.filter(
    (item) =>
      item.status === 'published' && Date.parse(item.updatedAt) >= startMs
  ).length;
}

function isRetryableYouTubeFailure(message: string): { retryable: boolean; delayMs: number } {
  if (/quotaExceeded|uploadLimitExceeded|rateLimitExceeded|429/i.test(message)) {
    return { retryable: true, delayMs: 4 * 60 * 60 * 1000 };
  }
  if (/500|502|503|504|ECONNRESET|ETIMEDOUT|fetch failed|temporarily/i.test(message)) {
    return { retryable: true, delayMs: 5 * 60 * 1000 };
  }
  return { retryable: false, delayMs: 0 };
}

export async function runDueScheduledPublications(storage: StorageProvider): Promise<void> {
  if (tickInFlight) return;
  tickInFlight = true;

  try {
    if (!fs.existsSync(SCHEDULE_DIR)) return;
    const files = await fsp.readdir(SCHEDULE_DIR);
    const nowMs = Date.now();

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const uid = file.replace(/\.json$/, '');
      if (!isValidId(uid)) continue;

      const state = await readUserScheduleState(uid).catch(() => null);
      if (!state || state.autoPublishPaused) continue;

      const autoSettings = await getAutomationSettings(uid);
      const effectiveDailyLimit = Math.min(state.dailyLimit, autoSettings.dailyLimit);
      let publishedToday = countPublishedToday(state.items, nowMs);

      for (const item of state.items) {
        if (publishedToday >= effectiveDailyLimit) break;
        if (item.status !== 'scheduled') continue;

        const targetMs = Date.parse(item.scheduledFor);
        if (!Number.isFinite(targetMs) || targetMs > nowMs) continue;

        // Prevent duplicate uploads across restarts or manual publishes
        const dup = await findDuplicatePublishedClip(uid, item.clipId, item.sourceKey || '');
        if (dup) {
          item.status = 'published';
          item.youtubeVideoId = dup.youtubeVideoId;
          item.watchUrl = dup.watchUrl;
          item.errorMessage = '';
          item.updatedAt = new Date().toISOString();
          await writeUserScheduleState(state);
          if (completionListener) {
            await completionListener(item);
          }
          continue;
        }

        item.status = 'publishing';
        item.updatedAt = new Date().toISOString();
        await writeUserScheduleState(state);

        try {
          const clipFilePath = await storage.findUserClipFile(uid, item.clipId);
          if (!clipFilePath) {
            throw new Error('Rendered clip file missing from server storage.');
          }
          const thumbPath = storage.getClipThumbnailPath(uid, item.clipId);
          const result = await uploadClipToYouTubeResumable({
            uid,
            clipFilePath,
            thumbnailPath: fs.existsSync(thumbPath) ? thumbPath : null,
            title: item.title,
            description: item.description,
            tags: item.tags,
            privacyStatus: item.privacyStatus,
          });

          await recordPublishedClip(uid, {
            clipId: item.clipId,
            sourceKey: item.sourceKey || item.clipId,
            youtubeVideoId: result.youtubeVideoId,
            watchUrl: result.watchUrl,
            publishedAtMs: Date.now(),
          });

          item.status = 'published';
          item.youtubeVideoId = result.youtubeVideoId;
          item.watchUrl = result.watchUrl;
          item.errorMessage = '';
          item.updatedAt = new Date().toISOString();
          publishedToday += 1;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Scheduled YouTube upload failed.';
          const nextRetries = (item.retryCount ?? 0) + 1;
          const retryCheck = isRetryableYouTubeFailure(msg);
          if (retryCheck.retryable && nextRetries <= 5) {
            item.status = 'scheduled';
            item.retryCount = nextRetries;
            item.scheduledFor = new Date(Date.now() + retryCheck.delayMs).toISOString();
            item.errorMessage = `${msg} (Retry ${nextRetries} scheduled)`;
          } else {
            item.status = 'failed';
            item.retryCount = nextRetries;
            item.errorMessage = msg;
          }
          item.updatedAt = new Date().toISOString();
        }

        await writeUserScheduleState(state);
        if (completionListener) {
          await completionListener(item);
        }
      }
    }
  } finally {
    tickInFlight = false;
  }
}

export function startBackgroundScheduler(storage: StorageProvider): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => {
    void runDueScheduledPublications(storage);
  }, 15000);
}

