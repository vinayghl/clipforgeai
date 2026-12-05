import type { User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';
import {
  BLUEPRINT_CONSTRAINTS,
  type ClipAssetRecord,
  type ProcessingJob,
  type PublishingStatus,
  type ScheduleStatus,
  type SourceVideo,
  type SubtitleStyle,
  type UserSettings,
} from '../types/studio';

function sanitizeString(value: string, maxLength: number): string {
  return value.trim().slice(0, maxLength);
}

function getFirestoreErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return String((err as { code?: unknown }).code || '').toLowerCase();
  }
  const msg = err instanceof Error ? err.message : String(err || '');
  if (/missing or insufficient permissions|permission-denied/i.test(msg)) return 'permission-denied';
  if (/not-found|no document to update/i.test(msg)) return 'not-found';
  return '';
}

export function assertValidId(id: string, label = 'id'): string {
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > BLUEPRINT_CONSTRAINTS.ID_MAX_LENGTH || !BLUEPRINT_CONSTRAINTS.ID_PATTERN.test(trimmed)) {
    throw new Error(`Invalid ${label} format.`);
  }
  return trimmed;
}

export async function upsertUserProfile(user: User): Promise<void> {
  const uid = assertValidId(user.uid, 'uid');
  const path = `users/${uid}`;
  const ref = doc(db, 'users', uid);

  try {
    const existing = await getDoc(ref);
    const displayName = sanitizeString(user.displayName || user.email?.split('@')[0] || 'Creator', 120);
    const photoURL = user.photoURL ? sanitizeString(user.photoURL, 512) : '';

    if (!existing.exists()) {
      await setDoc(ref, {
        uid,
        email: sanitizeString(user.email || 'unknown@creator.local', 254),
        displayName,
        ...(photoURL ? { photoURL } : {}),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const current = existing.data();
      if (current.displayName !== displayName || (current.photoURL || '') !== photoURL) {
        await updateDoc(ref, {
          displayName,
          ...(photoURL ? { photoURL } : {}),
          updatedAt: serverTimestamp(),
        });
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function ensureUserSettings(uidRaw: string): Promise<void> {
  const uid = assertValidId(uidRaw, 'uid');
  const path = `settings/${uid}`;
  const ref = doc(db, 'settings', uid);

  try {
    const existing = await getDoc(ref);
    if (!existing.exists()) {
      await setDoc(ref, {
        userId: uid,
        timezone: 'Asia/Kolkata',
        dailyLimit: 3,
        preferredSlots: ['09:00', '14:00', '19:30'],
        autoPublishPaused: false,
        defaultSubtitleStyle: 'clean',
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function updateUserSettings(
  uidRaw: string,
  payload: {
    timezone: string;
    dailyLimit: number;
    preferredSlots: string[];
    autoPublishPaused: boolean;
    defaultSubtitleStyle: SubtitleStyle;
  }
): Promise<void> {
  const uid = assertValidId(uidRaw, 'uid');
  const path = `settings/${uid}`;
  const ref = doc(db, 'settings', uid);

  const clampedDailyLimit = Math.min(
    BLUEPRINT_CONSTRAINTS.DAILY_LIMIT_MAX,
    Math.max(BLUEPRINT_CONSTRAINTS.DAILY_LIMIT_MIN, Math.round(payload.dailyLimit))
  );
  const cleanSlots = payload.preferredSlots
    .map((s) => s.trim().slice(0, 16))
    .filter(Boolean)
    .slice(0, BLUEPRINT_CONSTRAINTS.PREFERRED_SLOTS_MAX);

  try {
    await updateDoc(ref, {
      timezone: sanitizeString(payload.timezone || 'Asia/Kolkata', BLUEPRINT_CONSTRAINTS.TIMEZONE_MAX_LENGTH),
      dailyLimit: clampedDailyLimit,
      preferredSlots: cleanSlots,
      autoPublishPaused: Boolean(payload.autoPublishPaused),
      defaultSubtitleStyle: payload.defaultSubtitleStyle,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function createSourceVideoRecord(input: {
  videoId: string;
  userId: string;
  filename: string;
  originalName: string;
  mimeType: string;
  fileSize: number;
  filePath: string;
  storageProvider: 'local' | 's3';
}): Promise<void> {
  const videoId = assertValidId(input.videoId, 'videoId');
  const userId = assertValidId(input.userId, 'userId');
  const path = `source_videos/${videoId}`;

  try {
    await setDoc(doc(db, 'source_videos', videoId), {
      userId,
      filename: sanitizeString(input.filename, BLUEPRINT_CONSTRAINTS.FILENAME_MAX_LENGTH),
      originalName: sanitizeString(input.originalName, BLUEPRINT_CONSTRAINTS.FILENAME_MAX_LENGTH),
      mimeType: sanitizeString(input.mimeType || 'video/mp4', 100),
      fileSize: Math.max(0, Math.round(input.fileSize)),
      duration: 0,
      status: 'inspecting',
      totalClips: 0,
      filePath: sanitizeString(input.filePath, BLUEPRINT_CONSTRAINTS.FILEPATH_MAX_LENGTH),
      storageProvider: input.storageProvider,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateSourceVideoInspection(
  videoIdRaw: string,
  meta: {
    duration: number;
    width: number;
    height: number;
    fps: number;
    codec: string;
    thumbnailPath: string;
  }
): Promise<void> {
  const videoId = assertValidId(videoIdRaw, 'videoId');
  const path = `source_videos/${videoId}`;

  try {
    await updateDoc(doc(db, 'source_videos', videoId), {
      status: 'ready',
      duration: Math.max(0, meta.duration),
      width: Math.max(0, Math.round(meta.width)),
      height: Math.max(0, Math.round(meta.height)),
      fps: Math.max(0, meta.fps),
      codec: sanitizeString(meta.codec || 'unknown', 64),
      ...(meta.thumbnailPath ? { thumbnailPath: sanitizeString(meta.thumbnailPath, 512) } : {}),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function markSourceVideoFailed(videoIdRaw: string, errorMessage: string): Promise<void> {
  const videoId = assertValidId(videoIdRaw, 'videoId');
  const path = `source_videos/${videoId}`;
  try {
    await updateDoc(doc(db, 'source_videos', videoId), {
      status: 'failed',
      errorMessage: sanitizeString(errorMessage || 'Video inspection failed.', BLUEPRINT_CONSTRAINTS.ERROR_MESSAGE_MAX_LENGTH),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function retrySourceVideoInspection(videoIdRaw: string): Promise<void> {
  const videoId = assertValidId(videoIdRaw, 'videoId');
  const path = `source_videos/${videoId}`;
  try {
    await updateDoc(doc(db, 'source_videos', videoId), {
      status: 'inspecting',
      errorMessage: '',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function markSourceVideoProcessing(videoIdRaw: string): Promise<void> {
  const videoId = assertValidId(videoIdRaw, 'videoId');
  const path = `source_videos/${videoId}`;
  try {
    await updateDoc(doc(db, 'source_videos', videoId), {
      status: 'processing',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function markSourceVideoCompleted(videoIdRaw: string, totalClips: number): Promise<void> {
  const videoId = assertValidId(videoIdRaw, 'videoId');
  const path = `source_videos/${videoId}`;
  try {
    await updateDoc(doc(db, 'source_videos', videoId), {
      status: 'completed',
      totalClips: Math.max(0, Math.round(totalClips)),
      errorMessage: '',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function markSourceVideoHighlightFallbackReady(
  videoIdRaw: string,
  errorMessage: string
): Promise<void> {
  const videoId = assertValidId(videoIdRaw, 'videoId');
  const path = `source_videos/${videoId}`;
  try {
    await updateDoc(doc(db, 'source_videos', videoId), {
      status: 'ready',
      errorMessage: sanitizeString(errorMessage, BLUEPRINT_CONSTRAINTS.ERROR_MESSAGE_MAX_LENGTH),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteSourceVideoRecord(videoIdRaw: string): Promise<void> {
  const videoId = assertValidId(videoIdRaw, 'videoId');
  const path = `source_videos/${videoId}`;
  try {
    await deleteDoc(doc(db, 'source_videos', videoId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function createProcessingJobRecord(input: {
  jobId: string;
  userId: string;
  sourceVideoId: string;
  stage: ProcessingJob['stage'];
  idempotencyKey: string;
  progress?: number;
}): Promise<void> {
  const jobId = assertValidId(input.jobId, 'jobId');
  const userId = assertValidId(input.userId, 'userId');
  const sourceVideoId = assertValidId(input.sourceVideoId, 'sourceVideoId');
  const path = `processing_jobs/${jobId}`;

  try {
    await setDoc(doc(db, 'processing_jobs', jobId), {
      userId,
      sourceVideoId,
      stage: input.stage,
      status: 'running',
      progress: Math.min(100, Math.max(0, Math.round(input.progress ?? 45))),
      idempotencyKey: sanitizeString(input.idempotencyKey, 128),
      retryCount: 0,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateProcessingJobRecord(
  jobIdRaw: string,
  update: {
    stage?: ProcessingJob['stage'];
    status: ProcessingJob['status'];
    progress: number;
    errorMessage?: string;
    retryCount?: number;
  }
): Promise<void> {
  const jobId = assertValidId(jobIdRaw, 'jobId');
  const path = `processing_jobs/${jobId}`;
  try {
    await updateDoc(doc(db, 'processing_jobs', jobId), {
      ...(update.stage !== undefined ? { stage: update.stage } : {}),
      status: update.status,
      progress: Math.min(100, Math.max(0, Math.round(update.progress))),
      ...(update.errorMessage !== undefined
        ? { errorMessage: sanitizeString(update.errorMessage, BLUEPRINT_CONSTRAINTS.ERROR_MESSAGE_MAX_LENGTH) }
        : {}),
      ...(update.retryCount !== undefined ? { retryCount: Math.max(0, update.retryCount) } : {}),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteProcessingJobRecord(jobIdRaw: string): Promise<void> {
  const jobId = assertValidId(jobIdRaw, 'jobId');
  const path = `processing_jobs/${jobId}`;
  try {
    await deleteDoc(doc(db, 'processing_jobs', jobId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function createClipRecord(input: {
  clipId: string;
  userId: string;
  sourceVideoId: string;
  startTime: number;
  endTime: number;
  duration: number;
  title: string;
  description?: string;
  highlightScore: number;
  reason?: string;
  filePath?: string;
  thumbnailPath?: string;
}): Promise<void> {
  const clipId = assertValidId(input.clipId, 'clipId');
  const userId = assertValidId(input.userId, 'userId');
  const sourceVideoId = assertValidId(input.sourceVideoId, 'sourceVideoId');
  const path = `clips/${clipId}`;

  const startTime = Math.max(0, Number(input.startTime) || 0);
  const endTime = Math.max(startTime + 0.5, Number(input.endTime) || startTime + 1);
  const duration = Math.max(0.5, Number(input.duration) || endTime - startTime);
  const safeTitle = sanitizeString(input.title || 'Highlight Clip', 150) || 'Highlight Clip';
  const ref = doc(db, 'clips', clipId);

  try {
    await setDoc(ref, {
      userId,
      sourceVideoId,
      startTime,
      endTime,
      duration,
      title: safeTitle,
      ...(input.description ? { description: sanitizeString(input.description, 1000) } : {}),
      highlightScore: Math.min(100, Math.max(0, Math.round(input.highlightScore))),
      ...(input.reason ? { reason: sanitizeString(input.reason, 500) } : {}),
      status: 'completed',
      publishingStatus: 'pending',
      ...(input.filePath ? { filePath: sanitizeString(input.filePath, 512) } : {}),
      ...(input.thumbnailPath ? { thumbnailPath: sanitizeString(input.thumbnailPath, 512) } : {}),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    if (getFirestoreErrorCode(error) === 'permission-denied') {
      try {
        const existing = await getDoc(ref);
        if (existing.exists()) {
          return;
        }
      } catch {
        // Not readable or does not exist; fall through to structured Firestore error handler
      }
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteClipRecord(clipIdRaw: string): Promise<void> {
  const clipId = assertValidId(clipIdRaw, 'clipId');
  const path = `clips/${clipId}`;
  try {
    await deleteDoc(doc(db, 'clips', clipId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function updateClipEditedDetails(
  clipIdRaw: string,
  payload: {
    title: string;
    description?: string;
    startTime: number;
    endTime: number;
    duration: number;
    filePath: string;
    thumbnailPath: string;
  }
): Promise<void> {
  const clipId = assertValidId(clipIdRaw, 'clipId');
  const path = `clips/${clipId}`;
  const startTime = Math.max(0, Number(payload.startTime) || 0);
  const endTime = Math.max(startTime + 0.5, Number(payload.endTime) || startTime + 1);
  const duration = Math.max(0.5, Number(payload.duration) || endTime - startTime);

  try {
    await updateDoc(doc(db, 'clips', clipId), {
      title: sanitizeString(payload.title || 'Highlight Clip', 150) || 'Highlight Clip',
      ...(payload.description !== undefined
        ? { description: sanitizeString(payload.description, 1000) }
        : {}),
      startTime,
      endTime,
      duration,
      status: 'completed',
      filePath: sanitizeString(payload.filePath, 512),
      thumbnailPath: sanitizeString(payload.thumbnailPath, 512),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function updateClipPublishingStatus(
  clipIdRaw: string,
  publishingStatus: PublishingStatus
): Promise<void> {
  const clipId = assertValidId(clipIdRaw, 'clipId');
  const path = `clips/${clipId}`;
  try {
    await updateDoc(doc(db, 'clips', clipId), {
      publishingStatus,
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function createClipAssetRecord(input: {
  assetId: string;
  userId: string;
  clipId: string;
  assetType: ClipAssetRecord['assetType'];
  filePath: string;
  subtitleStyle?: SubtitleStyle;
  musicTrackId?: string;
}): Promise<void> {
  const assetId = assertValidId(input.assetId, 'assetId');
  const userId = assertValidId(input.userId, 'userId');
  const clipId = assertValidId(input.clipId, 'clipId');
  const path = `clip_assets/${assetId}`;

  try {
    await setDoc(doc(db, 'clip_assets', assetId), {
      userId,
      clipId,
      assetType: input.assetType,
      filePath: sanitizeString(input.filePath, 512) || `/processed/${userId}/${clipId}.mp4`,
      ...(input.subtitleStyle ? { subtitleStyle: input.subtitleStyle } : {}),
      ...(input.musicTrackId ? { musicTrackId: sanitizeString(input.musicTrackId, 128) } : {}),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function upsertClipMetadataRecord(input: {
  metadataId: string;
  userId: string;
  clipId: string;
  title: string;
  description: string;
  hashtags: string[];
  keywords: string[];
  isUpdate: boolean;
}): Promise<void> {
  const metadataId = assertValidId(input.metadataId, 'metadataId');
  const userId = assertValidId(input.userId, 'userId');
  const clipId = assertValidId(input.clipId, 'clipId');
  const path = `metadata/${metadataId}`;

  const cleanHashtags = input.hashtags
    .map((h) => sanitizeString(h, 64))
    .filter(Boolean)
    .slice(0, 15);
  const cleanKeywords = input.keywords
    .map((k) => sanitizeString(k, 64))
    .filter(Boolean)
    .slice(0, 20);

  const safeTitle = sanitizeString(input.title || 'YouTube Short', 100) || 'YouTube Short';
  const safeDescription = sanitizeString(input.description || '', 2000);
  const ref = doc(db, 'metadata', metadataId);

  const updatePayload = {
    title: safeTitle,
    description: safeDescription,
    hashtags: cleanHashtags,
    keywords: cleanKeywords,
    updatedAt: serverTimestamp(),
  };

  const createPayload = {
    userId,
    clipId,
    ...updatePayload,
    createdAt: serverTimestamp(),
  };

  let attemptedOp: OperationType = input.isUpdate ? OperationType.UPDATE : OperationType.CREATE;
  try {
    if (!input.isUpdate) {
      try {
        await setDoc(ref, createPayload);
      } catch (createErr) {
        if (getFirestoreErrorCode(createErr) === 'permission-denied') {
          try {
            // If metadata doc already exists in Firestore outside client snapshot cache, update allowed fields cleanly
            await updateDoc(ref, updatePayload);
            return;
          } catch (updateFallbackErr) {
            if (getFirestoreErrorCode(updateFallbackErr) !== 'not-found') {
              attemptedOp = OperationType.UPDATE;
              throw updateFallbackErr;
            }
          }
        }
        throw createErr;
      }
    } else {
      try {
        await updateDoc(ref, updatePayload);
      } catch (updateErr) {
        if (getFirestoreErrorCode(updateErr) === 'not-found') {
          attemptedOp = OperationType.CREATE;
          await setDoc(ref, createPayload);
          return;
        }
        throw updateErr;
      }
    }
  } catch (error) {
    handleFirestoreError(error, attemptedOp, path);
  }
}

export async function createMusicTrackRecord(input: {
  trackId: string;
  userId: string;
  title: string;
  artist: string;
  mood: string;
  bpm: number;
  duration: number;
  licenseType: string;
  filePath: string;
}): Promise<void> {
  const trackId = assertValidId(input.trackId, 'trackId');
  const userId = assertValidId(input.userId, 'userId');
  const path = `music_library/${trackId}`;

  const safeBpm = Math.min(300, Math.max(30, Math.round(Number(input.bpm) || 120)));
  const safeDuration = Math.max(0.1, Number(input.duration) || 1);

  try {
    await setDoc(doc(db, 'music_library', trackId), {
      userId,
      title: sanitizeString(input.title || 'Background Track', 120) || 'Background Track',
      artist: sanitizeString(input.artist || 'Creator Studio', 120) || 'Creator Studio',
      mood: sanitizeString(input.mood || 'Upbeat', 64) || 'Upbeat',
      bpm: safeBpm,
      duration: safeDuration,
      licenseType: sanitizeString(input.licenseType || 'Royalty-Free Commercial', 100) || 'Royalty-Free',
      filePath: sanitizeString(input.filePath, 512),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteMusicTrackRecord(trackIdRaw: string): Promise<void> {
  const trackId = assertValidId(trackIdRaw, 'trackId');
  const path = `music_library/${trackId}`;
  try {
    await deleteDoc(doc(db, 'music_library', trackId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function createScheduleRecord(input: {
  scheduleId: string;
  userId: string;
  clipId: string;
  youtubeAccountId?: string;
  scheduledFor: string;
  timezone: string;
  status: ScheduleStatus;
  youtubeVideoId?: string;
  errorMessage?: string;
}): Promise<void> {
  const scheduleId = assertValidId(input.scheduleId, 'scheduleId');
  const userId = assertValidId(input.userId, 'userId');
  const clipId = assertValidId(input.clipId, 'clipId');
  const path = `schedules/${scheduleId}`;

  const ref = doc(db, 'schedules', scheduleId);
  try {
    await setDoc(ref, {
      userId,
      clipId,
      ...(input.youtubeAccountId ? { youtubeAccountId: sanitizeString(input.youtubeAccountId, 128) } : {}),
      scheduledFor: sanitizeString(input.scheduledFor, 64),
      timezone: sanitizeString(input.timezone || 'Asia/Kolkata', 64),
      status: input.status,
      ...(input.youtubeVideoId ? { youtubeVideoId: sanitizeString(input.youtubeVideoId, 64) } : {}),
      ...(input.errorMessage ? { errorMessage: sanitizeString(input.errorMessage, 1000) } : {}),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    if (getFirestoreErrorCode(error) === 'permission-denied') {
      try {
        const existing = await getDoc(ref);
        if (existing.exists()) {
          return;
        }
      } catch {
        // Fall through to structured error handler
      }
    }
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function updateScheduleRecord(
  scheduleIdRaw: string,
  update: {
    scheduledFor?: string;
    timezone?: string;
    status?: ScheduleStatus;
    youtubeVideoId?: string;
    errorMessage?: string;
  }
): Promise<void> {
  const scheduleId = assertValidId(scheduleIdRaw, 'scheduleId');
  const path = `schedules/${scheduleId}`;
  try {
    await updateDoc(doc(db, 'schedules', scheduleId), {
      ...(update.scheduledFor !== undefined
        ? { scheduledFor: sanitizeString(update.scheduledFor, 64) }
        : {}),
      ...(update.timezone !== undefined ? { timezone: sanitizeString(update.timezone, 64) } : {}),
      ...(update.status !== undefined ? { status: update.status } : {}),
      ...(update.youtubeVideoId !== undefined
        ? { youtubeVideoId: sanitizeString(update.youtubeVideoId, 64) }
        : {}),
      ...(update.errorMessage !== undefined
        ? { errorMessage: sanitizeString(update.errorMessage, 1000) }
        : {}),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}

export async function deleteScheduleRecord(scheduleIdRaw: string): Promise<void> {
  const scheduleId = assertValidId(scheduleIdRaw, 'scheduleId');
  const path = `schedules/${scheduleId}`;
  try {
    await deleteDoc(doc(db, 'schedules', scheduleId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function createPublishingLog(input: {
  logId: string;
  userId: string;
  action: string;
  status: 'info' | 'success' | 'warning' | 'error';
  message: string;
  clipId?: string;
  scheduleId?: string;
  youtubeVideoId?: string;
}): Promise<void> {
  const logId = assertValidId(input.logId, 'logId');
  const userId = assertValidId(input.userId, 'userId');
  const path = `publishing_logs/${logId}`;

  try {
    await setDoc(doc(db, 'publishing_logs', logId), {
      userId,
      action: sanitizeString(input.action, 100),
      status: input.status,
      message: sanitizeString(input.message, 500),
      ...(input.clipId ? { clipId: sanitizeString(input.clipId, 128) } : {}),
      ...(input.scheduleId ? { scheduleId: sanitizeString(input.scheduleId, 128) } : {}),
      ...(input.youtubeVideoId ? { youtubeVideoId: sanitizeString(input.youtubeVideoId, 64) } : {}),
      createdAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

function sortByCreatedAtDesc<T extends { createdAt?: { toMillis?: () => number } }>(items: T[]): T[] {
  return [...items].sort((a, b) => {
    const aMs = a.createdAt?.toMillis ? a.createdAt.toMillis() : Date.now();
    const bMs = b.createdAt?.toMillis ? b.createdAt.toMillis() : Date.now();
    return bMs - aMs;
  });
}

export function subscribeUserOwnedCollection<T extends { id: string; createdAt?: { toMillis?: () => number } }>(
  collectionName: string,
  uidRaw: string,
  onData: (items: T[]) => void,
  maxItems = 50
): Unsubscribe {
  const uid = assertValidId(uidRaw, 'uid');
  const q = query(collection(db, collectionName), where('userId', '==', uid), limit(maxItems));

  return onSnapshot(
    q,
    (snapshot) => {
      const rows = snapshot.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<T, 'id'>),
      })) as T[];
      onData(sortByCreatedAtDesc(rows));
    },
    (error) => {
      handleFirestoreError(error, OperationType.LIST, collectionName);
    }
  );
}

export function subscribeUserSettings(
  uidRaw: string,
  onData: (settings: UserSettings | null) => void
): Unsubscribe {
  const uid = assertValidId(uidRaw, 'uid');
  const path = `settings/${uid}`;
  return onSnapshot(
    doc(db, 'settings', uid),
    (snapshot) => {
      if (!snapshot.exists()) {
        onData(null);
        return;
      }
      onData({
        id: snapshot.id,
        ...(snapshot.data() as Omit<UserSettings, 'id'>),
      });
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, path);
    }
  );
}

export async function upsertYouTubeAccountRecord(input: {
  accountId: string;
  userId: string;
  channelId: string;
  channelTitle: string;
  channelHandle?: string;
  thumbnailUrl?: string;
  status: 'connected' | 'disconnected' | 'token_expired';
}): Promise<void> {
  const accountId = assertValidId(input.accountId, 'accountId');
  const userId = assertValidId(input.userId, 'userId');
  const channelId = assertValidId(input.channelId, 'channelId');
  const path = `youtube_accounts/${accountId}`;

  try {
    const ref = doc(db, 'youtube_accounts', accountId);
    const existing = await getDoc(ref);
    const safeTitle = sanitizeString(input.channelTitle || 'YouTube Channel', 150) || 'YouTube Channel';
    const cleanHandle = input.channelHandle ? sanitizeString(input.channelHandle, 100) : '';
    const cleanThumb = input.thumbnailUrl ? sanitizeString(input.thumbnailUrl, 512) : '';
    if (!existing.exists()) {
      await setDoc(ref, {
        userId,
        channelId,
        channelTitle: safeTitle,
        ...(cleanHandle ? { channelHandle: cleanHandle } : {}),
        ...(cleanThumb ? { thumbnailUrl: cleanThumb } : {}),
        status: input.status,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } else {
      const current = existing.data();
      const unchanged =
        current.channelId === channelId &&
        current.channelTitle === safeTitle &&
        (current.channelHandle || '') === cleanHandle &&
        (current.thumbnailUrl || '') === cleanThumb &&
        current.status === input.status;
      if (!unchanged) {
        await updateDoc(ref, {
          channelId,
          channelTitle: safeTitle,
          ...(cleanHandle ? { channelHandle: cleanHandle } : {}),
          ...(cleanThumb ? { thumbnailUrl: cleanThumb } : {}),
          status: input.status,
          updatedAt: serverTimestamp(),
        });
      }
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteYouTubeAccountRecord(accountIdRaw: string): Promise<void> {
  const accountId = assertValidId(accountIdRaw, 'accountId');
  const path = `youtube_accounts/${accountId}`;
  try {
    await deleteDoc(doc(db, 'youtube_accounts', accountId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export type { SourceVideo };

