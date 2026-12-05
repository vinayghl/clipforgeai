import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { resolveStorageSubdir } from './paths.ts';

export type StorageKind = 'local' | 's3';

export interface StorageProvider {
  readonly kind: StorageKind;
  readonly tempRoot: string;
  ensureDirs(): Promise<void>;
  saveVideoFromTemp(tempFilePath: string, uid: string, videoId: string, safeFilename: string): Promise<string>;
  findUserVideoFile(uid: string, videoId: string): Promise<string | null>;
  getThumbnailPath(uid: string, videoId: string): string;
  findUserThumbnailFile(uid: string, id: string): Promise<string | null>;
  syncThumbnailToRemote(uid: string, id: string): Promise<void>;
  getClipOutputPath(uid: string, clipId: string): string;
  findUserClipFile(uid: string, clipId: string): Promise<string | null>;
  syncClipArtifactsToRemote(uid: string, clipId: string): Promise<void>;
  getClipThumbnailPath(uid: string, clipId: string): string;
  getClipSubtitlePath(uid: string, clipId: string): string;
  getTempAudioDir(uid: string, videoId: string): Promise<string>;
  saveMusicFromTemp(tempFilePath: string, uid: string, trackId: string, safeFilename: string): Promise<string>;
  findUserMusicFile(uid: string, trackId: string): Promise<string | null>;
  deleteMusicArtifacts(uid: string, trackId: string): Promise<void>;
  resolveStoragePath(relativeKey: string): string;
  deleteVideoArtifacts(uid: string, videoId: string): Promise<void>;
  deleteClipArtifacts(uid: string, clipId: string): Promise<void>;
  cleanupStaleTempFiles(maxAgeMs?: number): Promise<number>;
}

const SAFE_SEGMENT = /^[a-zA-Z0-9_-]{1,128}$/;

function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_SEGMENT.test(value)) {
    throw new Error(`Invalid ${label} identifier.`);
  }
}

export function sanitizeFilename(rawName: string): string {
  const base = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_');
  const trimmed = base.slice(0, 180);
  return trimmed.length > 0 ? trimmed : 'video.mp4';
}

async function moveFileSafe(src: string, dest: string): Promise<void> {
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EXDEV') {
      await fsp.copyFile(src, dest);
      await fsp.rm(src, { force: true });
    } else {
      throw err;
    }
  }
}

async function removeOldEntriesInDir(dirPath: string, cutoffMs: number): Promise<number> {
  if (!fs.existsSync(dirPath)) return 0;
  let removed = 0;
  const entries = await fsp.readdir(dirPath, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    const stat = await fsp.stat(full).catch(() => null);
    if (!stat) continue;
    if (stat.mtimeMs < cutoffMs) {
      await fsp.rm(full, { recursive: true, force: true }).catch(() => undefined);
      removed += 1;
    }
  }
  return removed;
}

export class LocalDiskStorage implements StorageProvider {
  readonly kind: StorageKind = 'local';
  readonly uploadsRoot: string;
  readonly processedRoot: string;
  readonly thumbnailsRoot: string;
  readonly musicRoot: string;
  readonly tempRoot: string;

  constructor(baseSubdir = '') {
    const prefix = baseSubdir ? `${baseSubdir}/` : '';
    this.uploadsRoot = resolveStorageSubdir(
      baseSubdir ? undefined : process.env.UPLOAD_DIR,
      `./${prefix}uploads`
    );
    this.processedRoot = resolveStorageSubdir(
      baseSubdir ? undefined : process.env.PROCESSED_DIR,
      `./${prefix}processed`
    );
    this.thumbnailsRoot = resolveStorageSubdir(
      baseSubdir ? undefined : process.env.THUMBNAILS_DIR,
      `./${prefix}thumbnails`
    );
    this.musicRoot = resolveStorageSubdir(
      baseSubdir ? undefined : process.env.MUSIC_DIR,
      `./${prefix}music`
    );
    this.tempRoot = path.resolve(this.uploadsRoot, '.tmp');
  }

  async ensureDirs(): Promise<void> {
    await Promise.all([
      fsp.mkdir(this.uploadsRoot, { recursive: true }),
      fsp.mkdir(this.processedRoot, { recursive: true }),
      fsp.mkdir(this.thumbnailsRoot, { recursive: true }),
      fsp.mkdir(this.musicRoot, { recursive: true }),
      fsp.mkdir(this.tempRoot, { recursive: true }),
    ]);
  }

  private confinePath(baseDir: string, targetPath: string): string {
    const resolved = path.resolve(targetPath);
    if (!resolved.startsWith(baseDir + path.sep)) {
      throw new Error('Path traversal rejected.');
    }
    return resolved;
  }

  resolveStoragePath(relativeKey: string): string {
    const cleaned = relativeKey.replace(/^\/+/, '');
    if (cleaned.startsWith('uploads/')) {
      return this.confinePath(this.uploadsRoot, path.resolve(this.uploadsRoot, cleaned.slice('uploads/'.length)));
    }
    if (cleaned.startsWith('processed/')) {
      return this.confinePath(
        this.processedRoot,
        path.resolve(this.processedRoot, cleaned.slice('processed/'.length))
      );
    }
    if (cleaned.startsWith('thumbnails/')) {
      return this.confinePath(
        this.thumbnailsRoot,
        path.resolve(this.thumbnailsRoot, cleaned.slice('thumbnails/'.length))
      );
    }
    if (cleaned.startsWith('music/')) {
      return this.confinePath(
        this.musicRoot,
        path.resolve(this.musicRoot, cleaned.slice('music/'.length))
      );
    }
    throw new Error('Unsupported storage prefix.');
  }

  async saveVideoFromTemp(
    tempFilePath: string,
    uid: string,
    videoId: string,
    rawFilename: string
  ): Promise<string> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(videoId, 'videoId');
    const safeName = sanitizeFilename(rawFilename);
    const targetDir = this.confinePath(this.uploadsRoot, path.join(this.uploadsRoot, uid, videoId));
    await fsp.mkdir(targetDir, { recursive: true });
    const targetFile = this.confinePath(targetDir, path.join(targetDir, safeName));
    await moveFileSafe(tempFilePath, targetFile);
    return `/uploads/${uid}/${videoId}/${safeName}`;
  }

  async findUserVideoFile(uid: string, videoId: string): Promise<string | null> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(videoId, 'videoId');
    const videoDir = this.confinePath(this.uploadsRoot, path.join(this.uploadsRoot, uid, videoId));
    if (!fs.existsSync(videoDir)) {
      return null;
    }
    const entries = await fsp.readdir(videoDir);
    const firstFile = entries.find((name) => !name.startsWith('.'));
    if (!firstFile) {
      return null;
    }
    return this.confinePath(videoDir, path.join(videoDir, firstFile));
  }

  getThumbnailPath(uid: string, videoId: string): string {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(videoId, 'videoId');
    const userThumbDir = this.confinePath(this.thumbnailsRoot, path.join(this.thumbnailsRoot, uid));
    if (!fs.existsSync(userThumbDir)) {
      fs.mkdirSync(userThumbDir, { recursive: true });
    }
    return this.confinePath(userThumbDir, path.join(userThumbDir, `${videoId}.jpg`));
  }

  async findUserThumbnailFile(uid: string, id: string): Promise<string | null> {
    const thumbPath = this.getThumbnailPath(uid, id);
    return fs.existsSync(thumbPath) ? thumbPath : null;
  }

  async syncThumbnailToRemote(): Promise<void> {
    // Local disk storage already stores thumbnails durably
  }

  getClipOutputPath(uid: string, clipId: string): string {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(clipId, 'clipId');
    const userClipDir = this.confinePath(this.processedRoot, path.join(this.processedRoot, uid));
    if (!fs.existsSync(userClipDir)) {
      fs.mkdirSync(userClipDir, { recursive: true });
    }
    return this.confinePath(userClipDir, path.join(userClipDir, `${clipId}.mp4`));
  }

  async findUserClipFile(uid: string, clipId: string): Promise<string | null> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(clipId, 'clipId');
    const clipFile = this.confinePath(this.processedRoot, path.join(this.processedRoot, uid, `${clipId}.mp4`));
    return fs.existsSync(clipFile) ? clipFile : null;
  }

  async syncClipArtifactsToRemote(): Promise<void> {
    // Local disk storage already stores clips durably
  }

  getClipThumbnailPath(uid: string, clipId: string): string {
    return this.getThumbnailPath(uid, clipId);
  }

  getClipSubtitlePath(uid: string, clipId: string): string {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(clipId, 'clipId');
    const userClipDir = this.confinePath(this.processedRoot, path.join(this.processedRoot, uid));
    if (!fs.existsSync(userClipDir)) {
      fs.mkdirSync(userClipDir, { recursive: true });
    }
    return this.confinePath(userClipDir, path.join(userClipDir, `${clipId}.ass`));
  }

  async getTempAudioDir(uid: string, videoId: string): Promise<string> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(videoId, 'videoId');
    const audioDir = this.confinePath(this.tempRoot, path.join(this.tempRoot, `audio_${uid}_${videoId}`));
    await fsp.mkdir(audioDir, { recursive: true });
    return audioDir;
  }

  async saveMusicFromTemp(
    tempFilePath: string,
    uid: string,
    trackId: string,
    rawFilename: string
  ): Promise<string> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(trackId, 'trackId');
    const safeName = sanitizeFilename(rawFilename);
    const targetDir = this.confinePath(this.musicRoot, path.join(this.musicRoot, uid, trackId));
    await fsp.mkdir(targetDir, { recursive: true });
    const targetFile = this.confinePath(targetDir, path.join(targetDir, safeName));
    await moveFileSafe(tempFilePath, targetFile);
    return `/music/${uid}/${trackId}/${safeName}`;
  }

  async findUserMusicFile(uid: string, trackId: string): Promise<string | null> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(trackId, 'trackId');
    const trackDir = this.confinePath(this.musicRoot, path.join(this.musicRoot, uid, trackId));
    if (!fs.existsSync(trackDir)) {
      return null;
    }
    const entries = await fsp.readdir(trackDir);
    const firstFile = entries.find((name) => !name.startsWith('.'));
    if (!firstFile) {
      return null;
    }
    return this.confinePath(trackDir, path.join(trackDir, firstFile));
  }

  async deleteMusicArtifacts(uid: string, trackId: string): Promise<void> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(trackId, 'trackId');
    const trackDir = this.confinePath(this.musicRoot, path.join(this.musicRoot, uid, trackId));
    await fsp.rm(trackDir, { recursive: true, force: true });
  }

  async deleteVideoArtifacts(uid: string, videoId: string): Promise<void> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(videoId, 'videoId');
    const videoDir = this.confinePath(this.uploadsRoot, path.join(this.uploadsRoot, uid, videoId));
    const thumbFile = this.confinePath(this.thumbnailsRoot, path.join(this.thumbnailsRoot, uid, `${videoId}.jpg`));
    await fsp.rm(videoDir, { recursive: true, force: true });
    await fsp.rm(thumbFile, { force: true });
  }

  async deleteClipArtifacts(uid: string, clipId: string): Promise<void> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(clipId, 'clipId');
    const clipFile = this.confinePath(this.processedRoot, path.join(this.processedRoot, uid, `${clipId}.mp4`));
    const assFile = this.confinePath(this.processedRoot, path.join(this.processedRoot, uid, `${clipId}.ass`));
    const thumbFile = this.confinePath(this.thumbnailsRoot, path.join(this.thumbnailsRoot, uid, `${clipId}.jpg`));
    await fsp.rm(clipFile, { force: true });
    await fsp.rm(assFile, { force: true });
    await fsp.rm(thumbFile, { force: true });
  }

  async cleanupStaleTempFiles(maxAgeMs = 2 * 60 * 60 * 1000): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    return removeOldEntriesInDir(this.tempRoot, cutoff);
  }
}

export class S3StorageAdapter implements StorageProvider {
  readonly kind: StorageKind = 's3';
  readonly tempRoot: string;
  private readonly staging: LocalDiskStorage;
  private readonly bucket: string;
  private readonly client: S3Client;

  constructor() {
    const bucket = process.env.S3_BUCKET?.trim() || '';
    const accessKeyId = process.env.S3_ACCESS_KEY_ID?.trim() || '';
    const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY?.trim() || '';
    const endpoint = process.env.S3_ENDPOINT?.trim() || undefined;
    const region = process.env.S3_REGION?.trim() || 'auto';

    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        'STORAGE_PROVIDER=s3 requires S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY environment variables.'
      );
    }

    this.bucket = bucket;
    this.client = new S3Client({
      region,
      ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
      credentials: {
        accessKeyId,
        secretAccessKey,
      },
    });
    this.staging = new LocalDiskStorage('.s3work');
    this.tempRoot = this.staging.tempRoot;
  }

  async ensureDirs(): Promise<void> {
    await this.staging.ensureDirs();
  }

  private async uploadFile(localPath: string, key: string, contentType: string): Promise<void> {
    const stream = fs.createReadStream(localPath);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: stream,
        ContentType: contentType,
      })
    );
  }

  private async downloadToLocal(key: string, destPath: string): Promise<boolean> {
    try {
      const resp = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
        })
      );
      if (!resp.Body) return false;
      await fsp.mkdir(path.dirname(destPath), { recursive: true });
      const tmpDest = `${destPath}.dl`;
      const nodeStream =
        resp.Body instanceof Readable
          ? resp.Body
          : Readable.fromWeb(resp.Body.transformToWebStream() as unknown as import('node:stream/web').ReadableStream);
      await pipeline(nodeStream, fs.createWriteStream(tmpDest));
      await moveFileSafe(tmpDest, destPath);
      return true;
    } catch {
      return false;
    }
  }

  private async deletePrefix(prefix: string): Promise<void> {
    const listed = await this.client
      .send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
        })
      )
      .catch(() => null);

    const keys = (listed?.Contents || []).map((obj) => obj.Key).filter((k): k is string => Boolean(k));
    if (keys.length === 0) return;

    await this.client
      .send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: { Objects: keys.map((Key) => ({ Key })) },
        })
      )
      .catch(() => undefined);
  }

  async saveVideoFromTemp(
    tempFilePath: string,
    uid: string,
    videoId: string,
    rawFilename: string
  ): Promise<string> {
    const relPath = await this.staging.saveVideoFromTemp(tempFilePath, uid, videoId, rawFilename);
    const localPath = this.staging.resolveStoragePath(relPath);
    const s3Key = relPath.replace(/^\/+/, '');
    await this.uploadFile(localPath, s3Key, 'video/mp4');
    return relPath;
  }

  async findUserVideoFile(uid: string, videoId: string): Promise<string | null> {
    const localHit = await this.staging.findUserVideoFile(uid, videoId);
    if (localHit) return localHit;

    assertSafeSegment(uid, 'uid');
    assertSafeSegment(videoId, 'videoId');
    const prefix = `uploads/${uid}/${videoId}/`;
    const listed = await this.client
      .send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, MaxKeys: 2 }))
      .catch(() => null);
    const firstKey = listed?.Contents?.find((o) => o.Key && !path.basename(o.Key).startsWith('.'))?.Key;
    if (!firstKey) return null;

    const safeName = sanitizeFilename(path.basename(firstKey));
    const destPath = path.join(this.staging.uploadsRoot, uid, videoId, safeName);
    const ok = await this.downloadToLocal(firstKey, destPath);
    return ok ? destPath : null;
  }

  getThumbnailPath(uid: string, videoId: string): string {
    return this.staging.getThumbnailPath(uid, videoId);
  }

  async findUserThumbnailFile(uid: string, id: string): Promise<string | null> {
    const localHit = await this.staging.findUserThumbnailFile(uid, id);
    if (localHit) return localHit;
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(id, 'id');
    const destPath = this.staging.getThumbnailPath(uid, id);
    const ok = await this.downloadToLocal(`thumbnails/${uid}/${id}.jpg`, destPath);
    return ok ? destPath : null;
  }

  async syncThumbnailToRemote(uid: string, id: string): Promise<void> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(id, 'id');
    const thumbPath = this.staging.getThumbnailPath(uid, id);
    if (fs.existsSync(thumbPath)) {
      await this.uploadFile(thumbPath, `thumbnails/${uid}/${id}.jpg`, 'image/jpeg');
    }
  }

  getClipOutputPath(uid: string, clipId: string): string {
    return this.staging.getClipOutputPath(uid, clipId);
  }

  async findUserClipFile(uid: string, clipId: string): Promise<string | null> {
    const localHit = await this.staging.findUserClipFile(uid, clipId);
    if (localHit) return localHit;
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(clipId, 'clipId');
    const destPath = this.staging.getClipOutputPath(uid, clipId);
    const ok = await this.downloadToLocal(`processed/${uid}/${clipId}.mp4`, destPath);
    return ok ? destPath : null;
  }

  async syncClipArtifactsToRemote(uid: string, clipId: string): Promise<void> {
    assertSafeSegment(uid, 'uid');
    assertSafeSegment(clipId, 'clipId');
    const mp4 = this.staging.getClipOutputPath(uid, clipId);
    if (fs.existsSync(mp4)) {
      await this.uploadFile(mp4, `processed/${uid}/${clipId}.mp4`, 'video/mp4');
    }
    const ass = this.staging.getClipSubtitlePath(uid, clipId);
    if (fs.existsSync(ass)) {
      await this.uploadFile(ass, `processed/${uid}/${clipId}.ass`, 'text/plain');
    }
    await this.syncThumbnailToRemote(uid, clipId);
  }

  getClipThumbnailPath(uid: string, clipId: string): string {
    return this.staging.getClipThumbnailPath(uid, clipId);
  }

  getClipSubtitlePath(uid: string, clipId: string): string {
    return this.staging.getClipSubtitlePath(uid, clipId);
  }

  async getTempAudioDir(uid: string, videoId: string): Promise<string> {
    return this.staging.getTempAudioDir(uid, videoId);
  }

  async saveMusicFromTemp(
    tempFilePath: string,
    uid: string,
    trackId: string,
    rawFilename: string
  ): Promise<string> {
    const relPath = await this.staging.saveMusicFromTemp(tempFilePath, uid, trackId, rawFilename);
    const localPath = this.staging.resolveStoragePath(relPath);
    await this.uploadFile(localPath, relPath.replace(/^\/+/, ''), 'audio/mpeg');
    return relPath;
  }

  async findUserMusicFile(uid: string, trackId: string): Promise<string | null> {
    const localHit = await this.staging.findUserMusicFile(uid, trackId);
    if (localHit) return localHit;

    assertSafeSegment(uid, 'uid');
    assertSafeSegment(trackId, 'trackId');
    const prefix = `music/${uid}/${trackId}/`;
    const listed = await this.client
      .send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, MaxKeys: 2 }))
      .catch(() => null);
    const firstKey = listed?.Contents?.find((o) => o.Key && !path.basename(o.Key).startsWith('.'))?.Key;
    if (!firstKey) return null;

    const safeName = sanitizeFilename(path.basename(firstKey));
    const destPath = path.join(this.staging.musicRoot, uid, trackId, safeName);
    const ok = await this.downloadToLocal(firstKey, destPath);
    return ok ? destPath : null;
  }

  async deleteMusicArtifacts(uid: string, trackId: string): Promise<void> {
    await this.staging.deleteMusicArtifacts(uid, trackId);
    await this.deletePrefix(`music/${uid}/${trackId}/`);
  }

  resolveStoragePath(relativeKey: string): string {
    return this.staging.resolveStoragePath(relativeKey);
  }

  async deleteVideoArtifacts(uid: string, videoId: string): Promise<void> {
    await this.staging.deleteVideoArtifacts(uid, videoId);
    await this.deletePrefix(`uploads/${uid}/${videoId}/`);
    await this.client
      .send(new DeleteObjectCommand({ Bucket: this.bucket, Key: `thumbnails/${uid}/${videoId}.jpg` }))
      .catch(() => undefined);
  }

  async deleteClipArtifacts(uid: string, clipId: string): Promise<void> {
    await this.staging.deleteClipArtifacts(uid, clipId);
    await Promise.all([
      this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: `processed/${uid}/${clipId}.mp4` })).catch(() => undefined),
      this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: `processed/${uid}/${clipId}.ass` })).catch(() => undefined),
      this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: `thumbnails/${uid}/${clipId}.jpg` })).catch(() => undefined),
    ]);
  }

  async cleanupStaleTempFiles(maxAgeMs = 2 * 60 * 60 * 1000): Promise<number> {
    return this.staging.cleanupStaleTempFiles(maxAgeMs);
  }
}

export function createStorageProvider(): StorageProvider {
  const configured = (process.env.STORAGE_PROVIDER || 'local').toLowerCase();
  if (configured === 's3') {
    return new S3StorageAdapter();
  }
  return new LocalDiskStorage();
}
