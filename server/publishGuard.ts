import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { isValidId } from './auth.ts';
import type { SubtitlePreset } from './media.ts';
import { DATA_PATHS, resolveStorageSubdir } from './paths.ts';
import type { StorageProvider } from './storage.ts';
import type { YouTubePrivacyStatus } from './youtubeApi.ts';

export type PublishFrequencyMode = 'immediate' | 'spaced' | 'daily_slots';
export type SplitMode = 'sequential' | 'ai_highlights';

export interface ServerAutomationSettings {
  uid: string;
  autoProcessOnUpload: boolean;
  autoPublishEnabled: boolean;
  splitMode: SplitMode;
  sequentialClipSeconds: number;
  splitUntilEnd: boolean;
  unlimitedDailyPublish: boolean;
  autoSubtitlesEnabled: boolean;
  maxClipsPerVideo: number;
  minQualityScore: number;
  minClipDuration: number;
  maxClipDuration: number;
  publishFrequency: PublishFrequencyMode;
  dailyLimit: number;
  uploadSpacingMinutes: number;
  defaultVisibility: YouTubePrivacyStatus;
  autoMetadataEnabled: boolean;
  backgroundMusicEnabled: boolean;
  defaultMusicTrackId: string;
  defaultSubtitleStyle: SubtitlePreset;
  timezone: string;
  preferredSlots: string[];
  updatedAt: string;
}

export interface PublishedClipRecord {
  clipId: string;
  sourceKey: string;
  youtubeVideoId: string;
  watchUrl: string;
  publishedAtMs: number;
}

interface PublishHistoryState {
  uid: string;
  records: PublishedClipRecord[];
}

function confineUserJsonFile(dir: string, uid: string): string {
  if (!isValidId(uid)) {
    throw new Error('Invalid uid.');
  }
  const resolved = path.resolve(dir, `${uid}.json`);
  if (!resolved.startsWith(dir + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  return resolved;
}

export function defaultAutomationSettings(uid: string): ServerAutomationSettings {
  return {
    uid,
    autoProcessOnUpload: true,
    autoPublishEnabled: true,
    splitMode: 'sequential',
    sequentialClipSeconds: 60,
    splitUntilEnd: true,
    unlimitedDailyPublish: true,
    autoSubtitlesEnabled: true,
    maxClipsPerVideo: 60,
    minQualityScore: 65,
    minClipDuration: 30,
    maxClipDuration: 60,
    publishFrequency: 'immediate',
    dailyLimit: 100,
    uploadSpacingMinutes: 0,
    defaultVisibility: 'public',
    autoMetadataEnabled: true,
    backgroundMusicEnabled: false,
    defaultMusicTrackId: '',
    defaultSubtitleStyle: 'creator',
    timezone: 'Asia/Kolkata',
    preferredSlots: ['09:00', '14:00', '19:30'],
    updatedAt: new Date().toISOString(),
  };
}

export async function getAutomationSettings(uid: string): Promise<ServerAutomationSettings> {
  const filePath = confineUserJsonFile(DATA_PATHS.settingsDir, uid);
  if (!fs.existsSync(filePath)) {
    return defaultAutomationSettings(uid);
  }
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ServerAutomationSettings>;
    return {
      ...defaultAutomationSettings(uid),
      ...parsed,
      uid,
    };
  } catch {
    return defaultAutomationSettings(uid);
  }
}

export async function saveAutomationSettings(
  uid: string,
  patch: Partial<ServerAutomationSettings>
): Promise<ServerAutomationSettings> {
  const current = await getAutomationSettings(uid);
  const minDur = Math.min(
    55,
    Math.max(15, Math.round(Number(patch.minClipDuration ?? current.minClipDuration)))
  );
  const maxDur = Math.min(
    60,
    Math.max(minDur + 5, Math.round(Number(patch.maxClipDuration ?? current.maxClipDuration)))
  );

  const freq: PublishFrequencyMode =
    patch.publishFrequency === 'spaced' || patch.publishFrequency === 'daily_slots'
      ? patch.publishFrequency
      : patch.publishFrequency === 'immediate'
        ? 'immediate'
        : current.publishFrequency;

  const vis: YouTubePrivacyStatus =
    patch.defaultVisibility === 'private' || patch.defaultVisibility === 'unlisted'
      ? patch.defaultVisibility
      : patch.defaultVisibility === 'public'
        ? 'public'
        : current.defaultVisibility;

  const subStyle: SubtitlePreset =
    patch.defaultSubtitleStyle === 'creator' || patch.defaultSubtitleStyle === 'minimal'
      ? patch.defaultSubtitleStyle
      : patch.defaultSubtitleStyle === 'clean'
        ? 'clean'
        : current.defaultSubtitleStyle;

  const splitMode: SplitMode =
    patch.splitMode === 'ai_highlights'
      ? 'ai_highlights'
      : patch.splitMode === 'sequential'
        ? 'sequential'
        : current.splitMode;

  const sequentialClipSeconds = Math.min(
    60,
    Math.max(15, Math.round(Number(patch.sequentialClipSeconds ?? current.sequentialClipSeconds)))
  );

  const next: ServerAutomationSettings = {
    ...current,
    autoProcessOnUpload:
      typeof patch.autoProcessOnUpload === 'boolean'
        ? patch.autoProcessOnUpload
        : current.autoProcessOnUpload,
    autoPublishEnabled:
      typeof patch.autoPublishEnabled === 'boolean'
        ? patch.autoPublishEnabled
        : current.autoPublishEnabled,
    splitMode,
    sequentialClipSeconds,
    splitUntilEnd:
      typeof patch.splitUntilEnd === 'boolean' ? patch.splitUntilEnd : current.splitUntilEnd,
    unlimitedDailyPublish:
      typeof patch.unlimitedDailyPublish === 'boolean'
        ? patch.unlimitedDailyPublish
        : current.unlimitedDailyPublish,
    autoSubtitlesEnabled:
      typeof patch.autoSubtitlesEnabled === 'boolean'
        ? patch.autoSubtitlesEnabled
        : current.autoSubtitlesEnabled,
    maxClipsPerVideo: Math.min(
      240,
      Math.max(1, Math.round(Number(patch.maxClipsPerVideo ?? current.maxClipsPerVideo)))
    ),
    minQualityScore: Math.min(
      100,
      Math.max(1, Math.round(Number(patch.minQualityScore ?? current.minQualityScore)))
    ),
    minClipDuration: minDur,
    maxClipDuration: maxDur,
    publishFrequency: freq,
    dailyLimit: Math.min(250, Math.max(1, Math.round(Number(patch.dailyLimit ?? current.dailyLimit)))),
    uploadSpacingMinutes: Math.min(
      1440,
      Math.max(0, Math.round(Number(patch.uploadSpacingMinutes ?? current.uploadSpacingMinutes)))
    ),
    defaultVisibility: vis,
    autoMetadataEnabled:
      typeof patch.autoMetadataEnabled === 'boolean'
        ? patch.autoMetadataEnabled
        : current.autoMetadataEnabled,
    backgroundMusicEnabled:
      typeof patch.backgroundMusicEnabled === 'boolean'
        ? patch.backgroundMusicEnabled
        : current.backgroundMusicEnabled,
    defaultMusicTrackId:
      typeof patch.defaultMusicTrackId === 'string' && (!patch.defaultMusicTrackId || isValidId(patch.defaultMusicTrackId))
        ? patch.defaultMusicTrackId.trim()
        : current.defaultMusicTrackId,
    defaultSubtitleStyle: subStyle,
    timezone:
      typeof patch.timezone === 'string' && patch.timezone.trim()
        ? patch.timezone.trim().slice(0, 64)
        : current.timezone,
    preferredSlots: Array.isArray(patch.preferredSlots)
      ? patch.preferredSlots.map((s) => String(s).trim().slice(0, 16)).filter(Boolean).slice(0, 12)
      : current.preferredSlots,
    updatedAt: new Date().toISOString(),
  };

  await fsp.mkdir(DATA_PATHS.settingsDir, { recursive: true });
  const filePath = confineUserJsonFile(DATA_PATHS.settingsDir, uid);
  await fsp.writeFile(filePath, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

async function readPublishHistory(uid: string): Promise<PublishHistoryState> {
  const filePath = confineUserJsonFile(DATA_PATHS.historyDir, uid);
  if (!fs.existsSync(filePath)) {
    return { uid, records: [] };
  }
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as PublishHistoryState;
    return { uid, records: Array.isArray(parsed.records) ? parsed.records : [] };
  } catch {
    return { uid, records: [] };
  }
}

async function writePublishHistory(state: PublishHistoryState): Promise<void> {
  await fsp.mkdir(DATA_PATHS.historyDir, { recursive: true });
  const filePath = confineUserJsonFile(DATA_PATHS.historyDir, state.uid);
  await fsp.writeFile(filePath, JSON.stringify(state, null, 2), 'utf8');
}

export async function findDuplicatePublishedClip(
  uid: string,
  clipId: string,
  sourceKey: string
): Promise<PublishedClipRecord | null> {
  const history = await readPublishHistory(uid);
  return (
    history.records.find(
      (r) => r.clipId === clipId || (sourceKey && r.sourceKey === sourceKey)
    ) ?? null
  );
}

export async function recordPublishedClip(
  uid: string,
  record: PublishedClipRecord
): Promise<void> {
  const history = await readPublishHistory(uid);
  if (history.records.some((r) => r.clipId === record.clipId)) {
    return;
  }
  history.records.unshift(record);
  if (history.records.length > 500) {
    history.records = history.records.slice(0, 500);
  }
  await writePublishHistory(history);
}

export async function evaluatePublishEligibility(
  uid: string,
  settings: ServerAutomationSettings
): Promise<{
  eligibleNow: boolean;
  reason?: string;
  nextEligibleIso?: string;
}> {
  if (!settings.autoPublishEnabled) {
    return { eligibleNow: false, reason: 'Automatic publishing is turned OFF.' };
  }

  const history = await readPublishHistory(uid);
  const nowMs = Date.now();

  if (!settings.unlimitedDailyPublish) {
    const dayStart = new Date(nowMs);
    dayStart.setUTCHours(0, 0, 0, 0);
    const dayStartMs = dayStart.getTime();
    const publishedToday = history.records.filter((r) => r.publishedAtMs >= dayStartMs).length;

    if (publishedToday >= settings.dailyLimit) {
      const tomorrow = new Date(dayStartMs + 24 * 60 * 60 * 1000 + 5 * 60 * 1000);
      return {
        eligibleNow: false,
        reason: `Daily limit of ${settings.dailyLimit} Shorts reached; queued for next day.`,
        nextEligibleIso: tomorrow.toISOString(),
      };
    }
  }

  if (settings.publishFrequency === 'daily_slots') {
    const slotMs = computeNextPreferredSlotMs(
      settings.preferredSlots,
      settings.timezone,
      nowMs + 60_000
    );
    return {
      eligibleNow: false,
      reason: 'Scheduled for next preferred daily publication slot.',
      nextEligibleIso: new Date(slotMs).toISOString(),
    };
  }

  const spacingMinutes =
    settings.publishFrequency === 'spaced'
      ? Math.max(5, settings.uploadSpacingMinutes || 60)
      : settings.uploadSpacingMinutes;

  if (spacingMinutes > 0 && history.records.length > 0) {
    const latestMs = history.records[0].publishedAtMs;
    const minNextMs = latestMs + spacingMinutes * 60_000;
    if (nowMs < minNextMs) {
      return {
        eligibleNow: false,
        reason: `Waiting ${spacingMinutes}m upload spacing interval before next YouTube Short.`,
        nextEligibleIso: new Date(minNextMs).toISOString(),
      };
    }
  }

  return { eligibleNow: true };
}

function computeNextPreferredSlotMs(slots: string[], timeZone: string, afterMs: number): number {
  const validSlots = slots
    .map((s) => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
      if (!m) return null;
      const h = Number(m[1]);
      const min = Number(m[2]);
      if (h < 0 || h > 23 || min < 0 || min > 59) return null;
      return { h, min };
    })
    .filter((v): v is { h: number; min: number } => Boolean(v))
    .sort((a, b) => a.h * 60 + a.min - (b.h * 60 + b.min));

  if (validSlots.length === 0) {
    return afterMs + 60 * 60 * 1000;
  }

  const getParts = (ms: number) => {
    try {
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      });
      const map = new Map(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
      return {
        hour: Number(map.get('hour') ?? 0),
        minute: Number(map.get('minute') ?? 0),
      };
    } catch {
      const d = new Date(ms);
      return { hour: d.getUTCHours(), minute: d.getUTCMinutes() };
    }
  };

  for (let offsetMin = 1; offsetMin <= 48 * 60; offsetMin += 1) {
    const candidateMs = afterMs + offsetMin * 60_000;
    const p = getParts(candidateMs);
    if (validSlots.some((s) => s.h === p.hour && s.min === p.minute)) {
      return candidateMs;
    }
  }
  return afterMs + 60 * 60 * 1000;
}

export async function findFirstAvailableMusicTrack(
  uid: string,
  preferredTrackId?: string,
  storage?: StorageProvider
): Promise<string | null> {
  if (!isValidId(uid)) return null;

  if (storage && preferredTrackId && isValidId(preferredTrackId)) {
    const fromStorage = await storage.findUserMusicFile(uid, preferredTrackId).catch(() => null);
    if (fromStorage) return fromStorage;
  }

  const musicRoot = resolveStorageSubdir(process.env.MUSIC_DIR, './music');
  const userMusicDir = path.resolve(musicRoot, uid);
  if (!userMusicDir.startsWith(musicRoot + path.sep) || !fs.existsSync(userMusicDir)) {
    return null;
  }

  if (preferredTrackId && isValidId(preferredTrackId)) {
    const preferredDir = path.resolve(userMusicDir, preferredTrackId);
    if (preferredDir.startsWith(userMusicDir + path.sep) && fs.existsSync(preferredDir)) {
      const files = await fsp.readdir(preferredDir);
      const match = files.find((f) => !f.startsWith('.'));
      if (match) return path.resolve(preferredDir, match);
    }
  }

  const trackDirs = await fsp.readdir(userMusicDir);
  for (const trackId of trackDirs) {
    if (!isValidId(trackId)) continue;
    const trackDir = path.resolve(userMusicDir, trackId);
    const stat = await fsp.stat(trackDir).catch(() => null);
    if (!stat?.isDirectory()) continue;
    const files = await fsp.readdir(trackDir);
    const audioFile = files.find((f) => !f.startsWith('.'));
    if (audioFile) {
      return path.resolve(trackDir, audioFile);
    }
  }
  return null;
}
