import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export type StorageKind = 'local' | 's3';

export interface StorageProvider {
  readonly kind: StorageKind;
  ensureDirs(): Promise<void>;
  saveVideoFromTemp(tempFilePath: string, uid: string, videoId: string, safeFilename: string): Promise<string>;
  findUserVideoFile(uid: string, videoId: string): Promise<string | null>;
  getThumbnailPath(uid: string, videoId: string): string;
  getClipOutputPath(uid: string, clipId: string): string;
  findUserClipFile(uid: string, clipId: string): Promise<string | null>;
  getClipThumbnailPath(uid: string, clipId: string): string;
  getClipSubtitlePath(uid: string, clipId: string): string;
  getTempAudioDir(uid: string, videoId: string): Promise<string>;
  saveMusicFromTemp(tempFilePath: string, uid: string, trackId: string, safeFilename: string): Promise<string>;
  findUserMusicFile(uid: string, trackId: string): Promise<string | null>;
  deleteMusicArtifacts(uid: string, trackId: string): Promise<void>;
  resolveStoragePath(relativeKey: string): string;
  deleteVideoArtifacts(uid: string, videoId: string): Promise<void>;
  deleteClipArtifacts(uid: string, clipId: string): Promise<void>;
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

export class LocalDiskStorage implements StorageProvider {
  readonly kind: StorageKind = 'local';
  readonly uploadsRoot: string;
  readonly processedRoot: string;
  readonly thumbnailsRoot: string;
  readonly musicRoot: string;
  readonly tempRoot: string;

  constructor(baseDir = process.cwd()) {
    this.uploadsRoot = path.resolve(baseDir, process.env.UPLOAD_DIR || './uploads');
    this.processedRoot = path.resolve(baseDir, process.env.PROCESSED_DIR || './processed');
    this.thumbnailsRoot = path.resolve(baseDir, process.env.THUMBNAILS_DIR || './thumbnails');
    this.musicRoot = path.resolve(baseDir, process.env.MUSIC_DIR || './music');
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
    await fsp.rename(tempFilePath, targetFile);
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
    await fsp.rename(tempFilePath, targetFile);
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
}

export class S3StorageAdapter implements StorageProvider {
  readonly kind: StorageKind = 's3';

  private assertConfigured(): never {
    throw new Error(
      'S3 storage provider selected, but S3 SDK adapter requires S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY.'
    );
  }

  async ensureDirs(): Promise<void> {
    if (!process.env.S3_BUCKET || !process.env.S3_ACCESS_KEY_ID || !process.env.S3_SECRET_ACCESS_KEY) {
      this.assertConfigured();
    }
  }

  async saveVideoFromTemp(): Promise<string> {
    this.assertConfigured();
  }

  async findUserVideoFile(): Promise<string | null> {
    this.assertConfigured();
  }

  getThumbnailPath(): string {
    this.assertConfigured();
  }

  getClipOutputPath(): string {
    this.assertConfigured();
  }

  async findUserClipFile(): Promise<string | null> {
    this.assertConfigured();
  }

  getClipThumbnailPath(): string {
    this.assertConfigured();
  }

  getClipSubtitlePath(): string {
    this.assertConfigured();
  }

  async getTempAudioDir(): Promise<string> {
    this.assertConfigured();
  }

  async saveMusicFromTemp(): Promise<string> {
    this.assertConfigured();
  }

  async findUserMusicFile(): Promise<string | null> {
    this.assertConfigured();
  }

  async deleteMusicArtifacts(): Promise<void> {
    this.assertConfigured();
  }

  resolveStoragePath(): string {
    this.assertConfigured();
  }

  async deleteVideoArtifacts(): Promise<void> {
    this.assertConfigured();
  }

  async deleteClipArtifacts(): Promise<void> {
    this.assertConfigured();
  }
}

export function createStorageProvider(): StorageProvider {
  const configured = (process.env.STORAGE_PROVIDER || 'local').toLowerCase();
  if (configured === 's3') {
    return new S3StorageAdapter();
  }
  return new LocalDiskStorage();
}
