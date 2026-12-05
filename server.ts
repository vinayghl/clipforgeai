import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { createServer as createViteServer } from 'vite';
import {
  type AuthenticatedRequest,
  createMediaToken,
  getConfiguredFirebaseProjectId,
  isValidId,
  requireFirebaseAuth,
  verifyBearerToken,
  verifyMediaToken,
} from './server/auth.ts';
import {
  checkFfmpegAvailable,
  extractFrameAtTimestamp,
  extractPreviewThumbnail,
  generateAssSubtitleFile,
  isLandscapeWidescreen,
  probeAudioFile,
  probeVideoFile,
  renderVerticalClipWithEffects,
  type SubtitleCue,
  type SubtitlePreset,
  type VerticalFramingMode,
} from './server/media.ts';
import { generateYouTubeClipMetadata } from './server/geminiPipeline.ts';
import { getHighlightJobSnapshot, startHighlightPipelineJob } from './server/jobs.ts';
import {
  deleteAutoPipelineJobsForVideo,
  enqueueAutoPipelineForVideo,
  getAutoPipelineJob,
  initializeAutoPipelineEngine,
  listAutoPipelineJobs,
  retryAutoPipelineJob,
} from './server/autoPipeline.ts';
import { ensureAppDataDirs } from './server/paths.ts';
import {
  getAutomationSettings,
  recordPublishedClip,
  saveAutomationSettings,
} from './server/publishGuard.ts';
import {
  deleteServerScheduleItem,
  listUserSchedules,
  startBackgroundScheduler,
  stopBackgroundScheduler,
  updateServerScheduleStatus,
  updateUserScheduleSettings,
  upsertServerScheduleItem,
  type ServerScheduleStatus,
} from './server/scheduler.ts';
import { createStorageProvider, sanitizeFilename } from './server/storage.ts';
import { fetchYouTubeChannelAnalytics, uploadClipToYouTubeResumable, type YouTubePrivacyStatus } from './server/youtubeApi.ts';
import {
  handleYouTubeAuthUrl,
  handleYouTubeCallback,
  handleYouTubeDisconnect,
  handleYouTubeRefresh,
  handleYouTubeStatus,
  isAllowedOriginUrl,
} from './server/youtubeOAuth.ts';

const PORT = Number(process.env.PORT || 3000);
const MAX_UPLOAD_MB = Math.max(50, Number(process.env.MAX_UPLOAD_SIZE_MB || '2048'));
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;

const ALLOWED_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v']);
const ALLOWED_MIME_TYPES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/x-matroska',
  'video/webm',
  'video/x-m4v',
  'application/octet-stream',
]);

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  const storage = createStorageProvider();
  await Promise.all([storage.ensureDirs(), ensureAppDataDirs()]);
  await storage.cleanupStaleTempFiles().catch(() => undefined);

  const ffmpegAvailable = await checkFfmpegAvailable();

  // Security headers (preserve iframe embed compatibility for AI Studio Preview)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // Strict origin-allowlisted CORS for /api routes (no wildcard '*' with credentials)
  app.use('/api', (req, res, next) => {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (originHeader) {
      const validated = isAllowedOriginUrl(originHeader);
      if (validated) {
        res.setHeader('Access-Control-Allow-Origin', originHeader);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
      } else if (req.method === 'OPTIONS') {
        res.status(403).json({ error: 'Origin not allowed by CORS policy.' });
        return;
      }
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    skip: (req) =>
      req.path === '/health' ||
      req.path.startsWith('/videos/upload/chunk/') ||
      req.path === '/media/sign' ||
      req.path === '/media/sign-batch',
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down.' },
  });

  const mediaSignLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Media token rate limit reached. Please slow down.' },
  });

  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Upload rate limit reached. Please try again in a few minutes.' },
  });

  const chunkUploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 2500,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Chunk upload rate limit reached. Please slow down.' },
  });

  app.use('/api', apiLimiter);

  const tempUploadDir = storage.tempRoot;
  await fsp.mkdir(tempUploadDir, { recursive: true });

  interface ChunkUploadSession {
    uploadId: string;
    uid: string;
    videoId: string;
    safeFilename: string;
    originalName: string;
    mimeType: string;
    fileSize: number;
    chunkSize: number;
    totalChunks: number;
    autoStart: boolean;
    receivedChunks: number[];
    createdAt: number;
  }

  const chunkSessionLocks = new Map<string, Promise<void>>();

  function withChunkSessionLock<T>(uploadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = chunkSessionLocks.get(uploadId) || Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current, () => current);
    chunkSessionLocks.set(uploadId, chained);
    return prev.then(fn, fn).finally(() => {
      release();
      if (chunkSessionLocks.get(uploadId) === chained) {
        chunkSessionLocks.delete(uploadId);
      }
    });
  }

  function resolveChunkSessionPaths(uploadId: string): {
    sessionDir: string;
    metaPath: string;
    partPath: string;
  } {
    if (!isValidId(uploadId)) {
      throw new Error('Invalid upload identifier.');
    }
    const sessionDir = path.resolve(tempUploadDir, `chunked_${uploadId}`);
    if (!sessionDir.startsWith(tempUploadDir + path.sep)) {
      throw new Error('Path traversal rejected.');
    }
    const metaPath = path.resolve(sessionDir, '.session.json');
    const partPath = path.resolve(sessionDir, 'part.bin');
    if (!metaPath.startsWith(sessionDir + path.sep) || !partPath.startsWith(sessionDir + path.sep)) {
      throw new Error('Path traversal rejected.');
    }
    return { sessionDir, metaPath, partPath };
  }

  const multerStorage = multer.diskStorage({
    destination: (_req, _file, cb) => {
      cb(null, tempUploadDir);
    },
    filename: (_req, file, cb) => {
      const safe = sanitizeFilename(file.originalname);
      cb(null, `${crypto.randomUUID()}_${safe}`);
    },
  });

  const uploadMiddleware = multer({
    storage: multerStorage,
    limits: {
      fileSize: MAX_UPLOAD_BYTES,
      files: 1,
    },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        cb(new Error(`Unsupported video format (${ext || 'unknown'}). Allowed: MP4, MOV, MKV, WEBM, M4V.`));
        return;
      }
      if (!ALLOWED_MIME_TYPES.has(file.mimetype.toLowerCase())) {
        cb(new Error(`Unsupported MIME type (${file.mimetype}).`));
        return;
      }
      cb(null, true);
    },
  });

  const ALLOWED_AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg']);
  const musicUploadMiddleware = multer({
    storage: multerStorage,
    limits: {
      fileSize: 50 * 1024 * 1024,
      files: 1,
    },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!ALLOWED_AUDIO_EXTENSIONS.has(ext)) {
        cb(new Error(`Unsupported audio format (${ext || 'unknown'}). Allowed: MP3, WAV, M4A, AAC, OGG.`));
        return;
      }
      cb(null, true);
    },
  });

  startBackgroundScheduler(storage);
  await initializeAutoPipelineEngine(storage);

  const cleanupTimer = setInterval(() => {
    void storage.cleanupStaleTempFiles().catch(() => undefined);
  }, 30 * 60 * 1000);

  app.get('/api/health', (_req, res) => {
    const youtubeClientIdConfigured = Boolean(process.env.YOUTUBE_CLIENT_ID?.trim());
    const youtubeClientSecretConfigured = Boolean(process.env.YOUTUBE_CLIENT_SECRET?.trim());
    const tokenEncryptionKeyConfigured = Boolean(process.env.TOKEN_ENCRYPTION_KEY?.trim());

    res.json({
      ok: true,
      storageProvider: storage.kind,
      ffmpegAvailable,
      maxUploadSizeMb: MAX_UPLOAD_MB,
      firebaseConfigured: Boolean(getConfiguredFirebaseProjectId()),
      youtubeOAuthConfigured:
        youtubeClientIdConfigured &&
        youtubeClientSecretConfigured &&
        tokenEncryptionKeyConfigured,
      youtubeSecrets: {
        clientId: youtubeClientIdConfigured,
        clientSecret: youtubeClientSecretConfigured,
        encryptionKey: tokenEncryptionKeyConfigured,
      },
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    });
  });

  app.post(
    '/api/videos/upload/init',
    uploadLimiter,
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const rawFilename = typeof req.body?.filename === 'string' ? req.body.filename.trim() : '';
      if (!rawFilename) {
        res.status(400).json({ error: 'Video filename is required.' });
        return;
      }

      const safeFilename = sanitizeFilename(rawFilename);
      const ext = path.extname(safeFilename).toLowerCase();
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        res.status(400).json({
          error: `Unsupported video format (${ext || 'unknown'}). Allowed: MP4, MOV, MKV, WEBM, M4V.`,
        });
        return;
      }

      const rawMime = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : '';
      const mimeType = rawMime || 'application/octet-stream';
      if (!ALLOWED_MIME_TYPES.has(mimeType)) {
        res.status(400).json({ error: `Unsupported MIME type (${mimeType}).` });
        return;
      }

      const fileSize = Number(req.body?.fileSize);
      if (!Number.isInteger(fileSize) || fileSize <= 0 || fileSize > MAX_UPLOAD_BYTES) {
        res.status(400).json({
          error: `Invalid file size. Must be between 1 byte and ${MAX_UPLOAD_MB} MB.`,
        });
        return;
      }

      const chunkSize = Number(req.body?.chunkSize);
      const maxChunkBytes = 10 * 1024 * 1024;
      if (!Number.isInteger(chunkSize) || chunkSize < 1024 || chunkSize > maxChunkBytes) {
        res.status(400).json({ error: 'Invalid chunk size (must be between 1 KB and 10 MB).' });
        return;
      }

      const totalChunks = Number(req.body?.totalChunks);
      const expectedTotalChunks = Math.ceil(fileSize / chunkSize);
      if (
        !Number.isInteger(totalChunks) ||
        totalChunks < 1 ||
        totalChunks > 2048 ||
        totalChunks !== expectedTotalChunks
      ) {
        res.status(400).json({ error: 'Total chunk count does not match fileSize and chunkSize.' });
        return;
      }

      const requestedVideoId = typeof req.body?.videoId === 'string' ? req.body.videoId.trim() : '';
      const videoId = isValidId(requestedVideoId) ? requestedVideoId : `vid_${crypto.randomUUID().replace(/-/g, '')}`;
      const uploadId = `up_${crypto.randomUUID().replace(/-/g, '')}`;
      const autoStart = req.body?.autoStart !== 'false' && req.body?.autoStart !== false;

      const { sessionDir, metaPath, partPath } = resolveChunkSessionPaths(uploadId);
      await fsp.mkdir(sessionDir, { recursive: true });
      await fsp.writeFile(partPath, Buffer.alloc(0));

      const session: ChunkUploadSession = {
        uploadId,
        uid: req.user.uid,
        videoId,
        safeFilename,
        originalName: rawFilename.slice(0, 255),
        mimeType,
        fileSize,
        chunkSize,
        totalChunks,
        autoStart,
        receivedChunks: [],
        createdAt: Date.now(),
      };
      await fsp.writeFile(metaPath, JSON.stringify(session), 'utf8');

      res.status(201).json({
        uploadId,
        videoId,
        chunkSize,
        totalChunks,
      });
    }
  );

  app.put(
    '/api/videos/upload/chunk/:uploadId',
    chunkUploadLimiter,
    requireFirebaseAuth,
    express.raw({ type: 'application/octet-stream', limit: '12mb' }),
    async (req: AuthenticatedRequest, res: Response) => {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const uploadId = String(req.params.uploadId || '');
      if (!isValidId(uploadId)) {
        res.status(400).json({ error: 'Invalid upload identifier.' });
        return;
      }

      const chunkIndex = Number(req.query.index);
      if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
        res.status(400).json({ error: 'Invalid chunk index.' });
        return;
      }

      if (!Buffer.isBuffer(req.body)) {
        res.status(400).json({ error: 'Expected raw binary application/octet-stream chunk payload.' });
        return;
      }

      const chunkBuffer = req.body;
      const { metaPath, partPath } = resolveChunkSessionPaths(uploadId);

      try {
        const result = await withChunkSessionLock(uploadId, async () => {
          if (!fs.existsSync(metaPath) || !fs.existsSync(partPath)) {
            return { status: 404 as const, error: 'Upload session not found or already completed.' };
          }

          const rawMeta = await fsp.readFile(metaPath, 'utf8');
          const session = JSON.parse(rawMeta) as ChunkUploadSession;

          if (session.uid !== req.user!.uid) {
            return { status: 403 as const, error: 'You do not have permission to write to this upload session.' };
          }

          if (chunkIndex >= session.totalChunks) {
            return { status: 400 as const, error: 'Chunk index out of range.' };
          }

          const offset = chunkIndex * session.chunkSize;
          const expectedSize =
            chunkIndex === session.totalChunks - 1
              ? session.fileSize - offset
              : session.chunkSize;

          if (chunkBuffer.length !== expectedSize) {
            return {
              status: 400 as const,
              error: `Chunk ${chunkIndex} size mismatch (expected ${expectedSize} bytes, received ${chunkBuffer.length} bytes).`,
            };
          }

          const fh = await fsp.open(partPath, 'r+');
          try {
            let written = 0;
            while (written < chunkBuffer.length) {
              const step = await fh.write(chunkBuffer, written, chunkBuffer.length - written, offset + written);
              written += step.bytesWritten;
            }
          } finally {
            await fh.close();
          }

          if (!session.receivedChunks.includes(chunkIndex)) {
            session.receivedChunks.push(chunkIndex);
            await fsp.writeFile(metaPath, JSON.stringify(session), 'utf8');
          }

          return {
            status: 200 as const,
            receivedCount: session.receivedChunks.length,
            totalChunks: session.totalChunks,
          };
        });

        if (result.status !== 200) {
          res.status(result.status).json({ error: result.error });
          return;
        }

        res.json({
          uploadId,
          chunkIndex,
          receivedCount: result.receivedCount,
          totalChunks: result.totalChunks,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to store video chunk.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/videos/upload/complete/:uploadId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const uploadId = String(req.params.uploadId || '');
      if (!isValidId(uploadId)) {
        res.status(400).json({ error: 'Invalid upload identifier.' });
        return;
      }

      const { sessionDir, metaPath, partPath } = resolveChunkSessionPaths(uploadId);

      try {
        const outcome = await withChunkSessionLock(uploadId, async () => {
          if (!fs.existsSync(metaPath) || !fs.existsSync(partPath)) {
            return { status: 404 as const, error: 'Upload session not found or already finalized.' };
          }

          const rawMeta = await fsp.readFile(metaPath, 'utf8');
          const session = JSON.parse(rawMeta) as ChunkUploadSession;

          if (session.uid !== req.user!.uid) {
            return { status: 403 as const, error: 'You do not have permission to complete this upload.' };
          }

          const uniqueChunks = new Set(session.receivedChunks);
          if (uniqueChunks.size !== session.totalChunks) {
            return {
              status: 400 as const,
              error: `Upload incomplete: received ${uniqueChunks.size} of ${session.totalChunks} chunks.`,
            };
          }

          const stat = await fsp.stat(partPath);
          if (stat.size !== session.fileSize) {
            return {
              status: 400 as const,
              error: `Assembled file size (${stat.size}) does not match expected size (${session.fileSize}).`,
            };
          }

          return { status: 200 as const, session };
        });

        if (outcome.status !== 200) {
          res.status(outcome.status).json({ error: outcome.error });
          return;
        }

        const { session } = outcome;
        const filePath = await storage.saveVideoFromTemp(
          partPath,
          req.user.uid,
          session.videoId,
          session.safeFilename
        );
        await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);

        const mediaToken = createMediaToken(req.user.uid, session.videoId, 7200);
        const autoSettings = await getAutomationSettings(req.user.uid);
        let autoPipelineJobId: string | undefined;

        if (session.autoStart && autoSettings.autoProcessOnUpload) {
          const autoJob = await enqueueAutoPipelineForVideo({
            uid: req.user.uid,
            sourceVideoId: session.videoId,
            sourceVideoName: session.originalName,
            storage,
          });
          autoPipelineJobId = autoJob.jobId;
        }

        res.status(201).json({
          videoId: session.videoId,
          filename: session.safeFilename,
          originalName: session.originalName,
          mimeType: session.mimeType,
          fileSize: session.fileSize,
          filePath,
          storageProvider: storage.kind,
          mediaToken,
          autoPipelineJobId,
        });
      } catch (err) {
        await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
        next(err);
      }
    }
  );

  app.delete(
    '/api/videos/upload/:uploadId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const uploadId = String(req.params.uploadId || '');
      if (!isValidId(uploadId)) {
        res.status(400).json({ error: 'Invalid upload identifier.' });
        return;
      }

      const { sessionDir, metaPath } = resolveChunkSessionPaths(uploadId);
      await withChunkSessionLock(uploadId, async () => {
        if (fs.existsSync(metaPath)) {
          const rawMeta = await fsp.readFile(metaPath, 'utf8').catch(() => '');
          if (rawMeta) {
            const session = JSON.parse(rawMeta) as Partial<ChunkUploadSession>;
            if (session.uid && session.uid !== req.user!.uid) {
              throw new Error('FORBIDDEN');
            }
          }
        }
        await fsp.rm(sessionDir, { recursive: true, force: true }).catch(() => undefined);
      }).catch((err: unknown) => {
        if (err instanceof Error && err.message === 'FORBIDDEN') {
          res.status(403).json({ error: 'You do not have permission to cancel this upload.' });
          return true;
        }
        return false;
      });

      if (!res.headersSent) {
        res.json({ aborted: true, uploadId });
      }
    }
  );

  app.post(
    '/api/videos/upload',
    uploadLimiter,
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      let aborted = false;
      req.on('aborted', () => {
        aborted = true;
      });

      uploadMiddleware.single('video')(req, res, async (err: unknown) => {
        const uploadedFile = req.file;

        if (aborted) {
          if (uploadedFile?.path) {
            await fsp.rm(uploadedFile.path, { force: true }).catch(() => undefined);
          }
          return;
        }

        if (err) {
          if (uploadedFile?.path) {
            await fsp.rm(uploadedFile.path, { force: true }).catch(() => undefined);
          }
          const message = err instanceof Error ? err.message : 'Video upload failed.';
          res.status(400).json({ error: message });
          return;
        }

        if (!uploadedFile || !req.user) {
          res.status(400).json({ error: 'No video file received.' });
          return;
        }

        const requestedVideoId = typeof req.body?.videoId === 'string' ? req.body.videoId.trim() : '';
        const videoId = isValidId(requestedVideoId) ? requestedVideoId : `vid_${crypto.randomUUID().replace(/-/g, '')}`;

        try {
          const safeFilename = sanitizeFilename(uploadedFile.originalname);
          const filePath = await storage.saveVideoFromTemp(
            uploadedFile.path,
            req.user.uid,
            videoId,
            safeFilename
          );
          const mediaToken = createMediaToken(req.user.uid, videoId, 7200);
          const autoStartRequested = req.body?.autoStart !== 'false' && req.body?.autoStart !== false;
          const autoSettings = await getAutomationSettings(req.user.uid);
          let autoPipelineJobId: string | undefined;

          if (autoStartRequested && autoSettings.autoProcessOnUpload) {
            const autoJob = await enqueueAutoPipelineForVideo({
              uid: req.user.uid,
              sourceVideoId: videoId,
              sourceVideoName: uploadedFile.originalname,
              storage,
            });
            autoPipelineJobId = autoJob.jobId;
          }

          res.status(201).json({
            videoId,
            filename: safeFilename,
            originalName: uploadedFile.originalname,
            mimeType: uploadedFile.mimetype || 'video/mp4',
            fileSize: uploadedFile.size,
            filePath,
            storageProvider: storage.kind,
            mediaToken,
            autoPipelineJobId,
          });
        } catch (saveErr) {
          await fsp.rm(uploadedFile.path, { force: true }).catch(() => undefined);
          next(saveErr);
        }
      });
    }
  );

  app.post(
    '/api/videos/:videoId/inspect',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const videoId = String(req.params.videoId || '');
      if (!req.user || !isValidId(videoId)) {
        res.status(400).json({ error: 'Invalid video identifier.' });
        return;
      }

      try {
        const diskPath = await storage.findUserVideoFile(req.user.uid, videoId);
        if (!diskPath) {
          res.status(404).json({ error: 'Uploaded video file not found on server storage.' });
          return;
        }

        const probe = await probeVideoFile(diskPath);
        const thumbDiskPath = storage.getThumbnailPath(req.user.uid, videoId);
        let thumbnailPath = '';

        try {
          await extractPreviewThumbnail(diskPath, thumbDiskPath, probe.duration);
          await storage.syncThumbnailToRemote(req.user.uid, videoId);
          thumbnailPath = `/thumbnails/${req.user.uid}/${videoId}.jpg`;
        } catch (thumbErr) {
          console.warn('Thumbnail extraction warning:', thumbErr);
        }

        const mediaToken = createMediaToken(req.user.uid, videoId, 7200);

        res.json({
          videoId,
          duration: probe.duration,
          width: probe.width,
          height: probe.height,
          fps: probe.fps,
          codec: probe.codec,
          hasAudio: probe.hasAudio,
          thumbnailPath,
          mediaToken,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to inspect video metadata.';
        res.status(422).json({ error: message });
      }
    }
  );

  app.post(
    '/api/media/sign',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const videoId = typeof req.body?.videoId === 'string' ? req.body.videoId.trim() : '';
      const clipId = typeof req.body?.clipId === 'string' ? req.body.clipId.trim() : '';
      const trackId = typeof req.body?.trackId === 'string' ? req.body.trackId.trim() : '';

      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      if (trackId) {
        if (!isValidId(trackId)) {
          res.status(400).json({ error: 'Invalid trackId.' });
          return;
        }
        const trackPath = await storage.findUserMusicFile(req.user.uid, trackId);
        if (!trackPath) {
          res.status(404).json({ error: 'Music track not found on server storage.' });
          return;
        }
        const mediaToken = createMediaToken(req.user.uid, trackId, 7200);
        res.json({ mediaToken });
        return;
      }

      if (clipId) {
        if (!isValidId(clipId)) {
          res.status(400).json({ error: 'Invalid clipId.' });
          return;
        }
        const clipPath = await storage.findUserClipFile(req.user.uid, clipId);
        if (!clipPath) {
          res.status(404).json({ error: 'Clip file not found on server storage.' });
          return;
        }
        const mediaToken = createMediaToken(req.user.uid, clipId, 7200);
        res.json({ mediaToken });
        return;
      }

      if (!isValidId(videoId)) {
        res.status(400).json({ error: 'Invalid videoId.' });
        return;
      }
      const diskPath = await storage.findUserVideoFile(req.user.uid, videoId);
      if (!diskPath) {
        res.status(404).json({ error: 'Video file not found on server storage.' });
        return;
      }
      const mediaToken = createMediaToken(req.user.uid, videoId, 7200);
      res.json({ mediaToken });
    }
  );

  app.post(
    '/api/media/sign-batch',
    mediaSignLimiter,
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }

      const rawVideos = Array.isArray(req.body?.videoIds) ? req.body.videoIds : [];
      const rawClips = Array.isArray(req.body?.clipIds) ? req.body.clipIds : [];
      const rawTracks = Array.isArray(req.body?.trackIds) ? req.body.trackIds : [];

      const uniqueFilter = (items: unknown[]) =>
        Array.from(
          new Set(
            items
              .filter((v): v is string => typeof v === 'string')
              .map((v) => v.trim())
              .filter((v) => isValidId(v))
          )
        );

      const videoIds = uniqueFilter(rawVideos).slice(0, 40);
      const clipIds = uniqueFilter(rawClips).slice(0, 80);
      const trackIds = uniqueFilter(rawTracks).slice(0, 30);

      const uid = req.user.uid;
      const tokens: Record<string, string> = {};
      const tasks: Array<{ id: string; resolvePath: () => Promise<string | null> }> = [
        ...videoIds.map((id) => ({ id, resolvePath: () => storage.findUserVideoFile(uid, id) })),
        ...clipIds.map((id) => ({ id, resolvePath: () => storage.findUserClipFile(uid, id) })),
        ...trackIds.map((id) => ({ id, resolvePath: () => storage.findUserMusicFile(uid, id) })),
      ].slice(0, 100);

      const CONCURRENCY = 10;
      for (let i = 0; i < tasks.length; i += CONCURRENCY) {
        const batch = tasks.slice(i, i + CONCURRENCY);
        await Promise.all(
          batch.map(async (item) => {
            const found = await item.resolvePath().catch(() => null);
            if (found) {
              tokens[item.id] = createMediaToken(uid, item.id, 7200);
            }
          })
        );
      }

      res.json({ tokens });
    }
  );

  app.get('/api/videos/:videoId/stream', async (req: Request, res: Response) => {
    const videoId = String(req.params.videoId || '');
    if (!isValidId(videoId)) {
      res.status(400).json({ error: 'Invalid video ID.' });
      return;
    }

    const tokenParam = typeof req.query.token === 'string' ? req.query.token : '';
    const tokenVerified = tokenParam ? verifyMediaToken(tokenParam, videoId) : null;
    const headerUser = !tokenVerified ? await verifyBearerToken(req.headers.authorization) : null;
    const uid = tokenVerified?.uid || headerUser?.uid;

    if (!uid) {
      res.status(401).json({ error: 'Unauthorized media request.' });
      return;
    }

    const diskPath = await storage.findUserVideoFile(uid, videoId);
    if (!diskPath || !fs.existsSync(diskPath)) {
      res.status(404).json({ error: 'Video stream not found.' });
      return;
    }

    const stat = await fsp.stat(diskPath);
    const fileSize = stat.size;
    const ext = path.extname(diskPath).toLowerCase();
    const contentType =
      ext === '.mov'
        ? 'video/quicktime'
        : ext === '.webm'
          ? 'video/webm'
          : ext === '.mkv'
            ? 'video/x-matroska'
            : 'video/mp4';

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : Math.min(start + 2 * 1024 * 1024, fileSize - 1);
      if (start >= fileSize || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType,
        'Cache-Control': 'private, max-age=300',
      });
      fs.createReadStream(diskPath, { start, end }).pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=300',
    });
    fs.createReadStream(diskPath).pipe(res);
  });

  app.get('/api/videos/:videoId/thumbnail', async (req: Request, res: Response) => {
    const videoId = String(req.params.videoId || '');
    if (!isValidId(videoId)) {
      res.status(400).json({ error: 'Invalid video ID.' });
      return;
    }

    const tokenParam = typeof req.query.token === 'string' ? req.query.token : '';
    const tokenVerified = tokenParam ? verifyMediaToken(tokenParam, videoId) : null;
    const headerUser = !tokenVerified ? await verifyBearerToken(req.headers.authorization) : null;
    const uid = tokenVerified?.uid || headerUser?.uid;

    if (!uid) {
      res.status(401).json({ error: 'Unauthorized thumbnail request.' });
      return;
    }

    const thumbPath = await storage.findUserThumbnailFile(uid, videoId);
    if (!thumbPath || !fs.existsSync(thumbPath)) {
      res.status(404).json({ error: 'Thumbnail not generated yet.' });
      return;
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=600');
    fs.createReadStream(thumbPath).pipe(res);
  });

  app.delete(
    '/api/videos/:videoId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const videoId = String(req.params.videoId || '');
      if (!req.user || !isValidId(videoId)) {
        res.status(400).json({ error: 'Invalid video ID.' });
        return;
      }

      await storage.deleteVideoArtifacts(req.user.uid, videoId);
      await deleteAutoPipelineJobsForVideo(req.user.uid, videoId);
      res.json({ deleted: true, videoId });
    }
  );

  app.post(
    '/api/videos/:videoId/process-highlights',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const videoId = String(req.params.videoId || '');
      if (!req.user || !isValidId(videoId)) {
        res.status(400).json({ error: 'Invalid video ID.' });
        return;
      }

      const diskPath = await storage.findUserVideoFile(req.user.uid, videoId);
      if (!diskPath) {
        res.status(404).json({ error: 'Source video file not found on server storage.' });
        return;
      }

      const maxClips = Math.min(240, Math.max(1, Number(req.body?.maxClips || 60)));
      const regenerate = Boolean(req.body?.regenerate);
      const rawStyle = typeof req.body?.subtitleStyle === 'string' ? req.body.subtitleStyle : 'clean';
      const subtitleStyle: SubtitlePreset =
        rawStyle === 'creator' || rawStyle === 'minimal' ? rawStyle : 'clean';
      const job = startHighlightPipelineJob(req.user.uid, videoId, storage, {
        maxClips,
        regenerate,
        subtitleStyle,
      });
      res.status(202).json(job);
    }
  );

  app.get('/api/jobs/:jobId', requireFirebaseAuth, (req: AuthenticatedRequest, res: Response) => {
    const jobId = String(req.params.jobId || '');
    if (!req.user || !isValidId(jobId)) {
      res.status(400).json({ error: 'Invalid job ID.' });
      return;
    }
    const job = getHighlightJobSnapshot(jobId, req.user.uid);
    if (!job) {
      res.status(404).json({ error: 'Processing job not found.' });
      return;
    }
    res.json(job);
  });

  app.get('/api/clips/:clipId/stream', async (req: Request, res: Response) => {
    const clipId = String(req.params.clipId || '');
    if (!isValidId(clipId)) {
      res.status(400).json({ error: 'Invalid clip ID.' });
      return;
    }

    const tokenParam = typeof req.query.token === 'string' ? req.query.token : '';
    const tokenVerified = tokenParam ? verifyMediaToken(tokenParam, clipId) : null;
    const headerUser = !tokenVerified ? await verifyBearerToken(req.headers.authorization) : null;
    const uid = tokenVerified?.uid || headerUser?.uid;

    if (!uid) {
      res.status(401).json({ error: 'Unauthorized clip stream request.' });
      return;
    }

    const clipPath = await storage.findUserClipFile(uid, clipId);
    if (!clipPath || !fs.existsSync(clipPath)) {
      res.status(404).json({ error: 'Clip file not found.' });
      return;
    }

    const stat = await fsp.stat(clipPath);
    const fileSize = stat.size;
    const isDownload = req.query.download === '1';

    if (isDownload) {
      res.setHeader('Content-Disposition', `attachment; filename="${clipId}.mp4"`);
    }

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      const start = Number(match[1]);
      const end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : Math.min(start + 2 * 1024 * 1024, fileSize - 1);
      if (start >= fileSize || start > end) {
        res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
        return;
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': 'video/mp4',
        'Cache-Control': 'private, max-age=300',
      });
      fs.createReadStream(clipPath, { start, end }).pipe(res);
      return;
    }

    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=300',
    });
    fs.createReadStream(clipPath).pipe(res);
  });

  app.get('/api/clips/:clipId/thumbnail', async (req: Request, res: Response) => {
    const clipId = String(req.params.clipId || '');
    if (!isValidId(clipId)) {
      res.status(400).json({ error: 'Invalid clip ID.' });
      return;
    }

    const tokenParam = typeof req.query.token === 'string' ? req.query.token : '';
    const tokenVerified = tokenParam ? verifyMediaToken(tokenParam, clipId) : null;
    const headerUser = !tokenVerified ? await verifyBearerToken(req.headers.authorization) : null;
    const uid = tokenVerified?.uid || headerUser?.uid;

    if (!uid) {
      res.status(401).json({ error: 'Unauthorized thumbnail request.' });
      return;
    }

    const thumbPath = await storage.findUserThumbnailFile(uid, clipId);
    if (!thumbPath || !fs.existsSync(thumbPath)) {
      res.status(404).json({ error: 'Clip thumbnail not generated yet.' });
      return;
    }

    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=600');
    fs.createReadStream(thumbPath).pipe(res);
  });

  app.delete(
    '/api/clips/:clipId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const clipId = String(req.params.clipId || '');
      if (!req.user || !isValidId(clipId)) {
        res.status(400).json({ error: 'Invalid clip ID.' });
        return;
      }
      await storage.deleteClipArtifacts(req.user.uid, clipId);
      res.json({ deleted: true, clipId });
    }
  );

  app.post(
    '/api/clips/:clipId/render',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const clipId = String(req.params.clipId || '');
      const sourceVideoId =
        typeof req.body?.sourceVideoId === 'string' ? req.body.sourceVideoId.trim() : '';

      if (!req.user || !isValidId(clipId) || !isValidId(sourceVideoId)) {
        res.status(400).json({ error: 'Invalid clipId or sourceVideoId.' });
        return;
      }

      const sourceVideoPath = await storage.findUserVideoFile(req.user.uid, sourceVideoId);
      if (!sourceVideoPath) {
        res.status(404).json({ error: 'Source video file not found on server storage.' });
        return;
      }

      let tempRenderPath = '';
      try {
        const probe = await probeVideoFile(sourceVideoPath);
        const startTime = Math.max(0, Number(req.body?.startTime ?? 0));
        const requestedEnd = Number(req.body?.endTime ?? startTime + 30);
        const endTime = Math.min(probe.duration, Math.max(startTime + 2, requestedEnd));
        const duration = Math.round((endTime - startTime) * 10) / 10;

        const requestedFraming = req.body?.framingMode;
        const framingMode: VerticalFramingMode =
          requestedFraming === 'blur_backdrop'
            ? 'blur_backdrop'
            : requestedFraming === 'crop_center'
              ? 'crop_center'
              : isLandscapeWidescreen(probe.width, probe.height)
                ? 'blur_backdrop'
                : 'crop_center';
        const subtitleStyle: SubtitlePreset =
          req.body?.subtitleStyle === 'creator' || req.body?.subtitleStyle === 'minimal'
            ? req.body.subtitleStyle
            : 'clean';
        const burnSubtitles = req.body?.burnSubtitles !== false;

        const rawCues = Array.isArray(req.body?.subtitleCues) ? req.body.subtitleCues : [];
        const captionText: string = typeof req.body?.captionText === 'string' ? req.body.captionText.trim() : '';
        const cues: SubtitleCue[] = [];

        if (rawCues.length > 0) {
          for (const c of rawCues) {
            const txt = String(c?.text || '').trim();
            if (!txt) continue;
            const s = Math.max(0, Number(c?.startTime ?? 0));
            const e = Math.min(duration, Math.max(s + 0.4, Number(c?.endTime ?? s + 3)));
            cues.push({ startTime: s, endTime: e, text: txt });
          }
        } else if (captionText) {
          const lines: string[] = captionText
            .split(/\r?\n+/)
            .map((l: string) => l.trim())
            .filter(Boolean);
          const chunkLen = duration / Math.max(1, lines.length);
          lines.forEach((line: string, idx: number) => {
            cues.push({
              startTime: Math.round(idx * chunkLen * 10) / 10,
              endTime: Math.round((idx + 1) * chunkLen * 10) / 10,
              text: line,
            });
          });
        }

        const outputAssPath = storage.getClipSubtitlePath(req.user.uid, clipId);
        let assPathToBurn: string | null = null;
        if (burnSubtitles && cues.length > 0) {
          await generateAssSubtitleFile(outputAssPath, cues, subtitleStyle);
          assPathToBurn = outputAssPath;
        }

        const musicTrackId =
          typeof req.body?.musicTrackId === 'string' ? req.body.musicTrackId.trim() : '';
        let musicTrackPath: string | null = null;
        if (musicTrackId) {
          if (!isValidId(musicTrackId)) {
            res.status(400).json({ error: 'Invalid musicTrackId.' });
            return;
          }
          musicTrackPath = await storage.findUserMusicFile(req.user.uid, musicTrackId);
          if (!musicTrackPath) {
            res.status(404).json({ error: 'Selected background music file was not found.' });
            return;
          }
        }

        const musicVolume = Math.min(0.8, Math.max(0.02, Number(req.body?.musicVolume ?? 0.2)));
        const outputClipPath = storage.getClipOutputPath(req.user.uid, clipId);
        tempRenderPath = `${outputClipPath}.rendering.mp4`;

        await renderVerticalClipWithEffects({
          sourceVideoPath,
          outputClipPath: tempRenderPath,
          startTime,
          duration,
          hasAudio: probe.hasAudio,
          framingMode,
          subtitleAssPath: assPathToBurn,
          musicTrackPath,
          musicVolume,
        });

        await fsp.rename(tempRenderPath, outputClipPath);
        tempRenderPath = '';

        const thumbPath = storage.getClipThumbnailPath(req.user.uid, clipId);
        const thumbAt = Number(req.body?.thumbnailTimestamp ?? Math.min(2, duration * 0.2));
        await extractFrameAtTimestamp(outputClipPath, thumbPath, thumbAt).catch(() => undefined);
        await storage.syncClipArtifactsToRemote(req.user.uid, clipId);

        const mediaToken = createMediaToken(req.user.uid, clipId, 7200);
        res.json({
          clipId,
          startTime,
          endTime,
          duration,
          framingMode,
          subtitleStyle,
          hasSubtitles: Boolean(assPathToBurn),
          hasMusic: Boolean(musicTrackPath),
          filePath: `/processed/${req.user.uid}/${clipId}.mp4`,
          thumbnailPath: `/thumbnails/${req.user.uid}/${clipId}.jpg`,
          mediaToken,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to render vertical clip.';
        res.status(500).json({ error: message });
      } finally {
        if (tempRenderPath) {
          await fsp.rm(tempRenderPath, { force: true }).catch(() => undefined);
        }
      }
    }
  );

  app.post(
    '/api/clips/:clipId/thumbnail',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const clipId = String(req.params.clipId || '');
      if (!req.user || !isValidId(clipId)) {
        res.status(400).json({ error: 'Invalid clip ID.' });
        return;
      }

      const clipPath = await storage.findUserClipFile(req.user.uid, clipId);
      if (!clipPath) {
        res.status(404).json({ error: 'Clip file not found on server storage.' });
        return;
      }

      try {
        const timestampSeconds = Math.max(0, Number(req.body?.timestampSeconds ?? 1));
        const thumbPath = storage.getClipThumbnailPath(req.user.uid, clipId);
        await extractFrameAtTimestamp(clipPath, thumbPath, timestampSeconds);
        await storage.syncThumbnailToRemote(req.user.uid, clipId);
        const mediaToken = createMediaToken(req.user.uid, clipId, 7200);
        res.json({
          clipId,
          thumbnailPath: `/thumbnails/${req.user.uid}/${clipId}.jpg`,
          mediaToken,
          updatedAt: Date.now(),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to extract clip frame thumbnail.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/clips/:clipId/metadata',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const clipId = String(req.params.clipId || '');
      if (!req.user || !isValidId(clipId)) {
        res.status(400).json({ error: 'Invalid clip ID.' });
        return;
      }

      const clipTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      if (!clipTitle) {
        res.status(400).json({ error: 'Clip title context is required for metadata generation.' });
        return;
      }

      try {
        const generated = await generateYouTubeClipMetadata({
          clipTitle,
          clipDescription:
            typeof req.body?.description === 'string' ? req.body.description : undefined,
          reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
          transcriptSnippet:
            typeof req.body?.transcriptSnippet === 'string' ? req.body.transcriptSnippet : undefined,
        });
        res.json(generated);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'AI metadata generation failed.';
        res.status(500).json({ error: message });
      }
    }
  );

  app.post(
    '/api/music/upload',
    requireFirebaseAuth,
    (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
      musicUploadMiddleware.single('track')(req, res, async (err: unknown) => {
        const uploadedFile = req.file;
        if (err) {
          if (uploadedFile?.path) {
            await fsp.rm(uploadedFile.path, { force: true }).catch(() => undefined);
          }
          res.status(400).json({ error: err instanceof Error ? err.message : 'Music upload failed.' });
          return;
        }
        if (!uploadedFile || !req.user) {
          res.status(400).json({ error: 'No audio file received.' });
          return;
        }

        const requestedTrackId =
          typeof req.body?.trackId === 'string' ? req.body.trackId.trim() : '';
        const trackId = isValidId(requestedTrackId)
          ? requestedTrackId
          : `trk_${crypto.randomUUID().replace(/-/g, '')}`;

        try {
          const probe = await probeAudioFile(uploadedFile.path);
          const safeFilename = sanitizeFilename(uploadedFile.originalname);
          const filePath = await storage.saveMusicFromTemp(
            uploadedFile.path,
            req.user.uid,
            trackId,
            safeFilename
          );
          const mediaToken = createMediaToken(req.user.uid, trackId, 7200);
          res.status(201).json({
            trackId,
            filePath,
            duration: probe.duration,
            codec: probe.codec,
            mediaToken,
          });
        } catch (saveErr) {
          await fsp.rm(uploadedFile.path, { force: true }).catch(() => undefined);
          next(saveErr);
        }
      });
    }
  );

  app.get('/api/music/:trackId/stream', async (req: Request, res: Response) => {
    const trackId = String(req.params.trackId || '');
    if (!isValidId(trackId)) {
      res.status(400).json({ error: 'Invalid track ID.' });
      return;
    }

    const tokenParam = typeof req.query.token === 'string' ? req.query.token : '';
    const tokenVerified = tokenParam ? verifyMediaToken(tokenParam, trackId) : null;
    const headerUser = !tokenVerified ? await verifyBearerToken(req.headers.authorization) : null;
    const uid = tokenVerified?.uid || headerUser?.uid;

    if (!uid) {
      res.status(401).json({ error: 'Unauthorized audio stream request.' });
      return;
    }

    const trackPath = await storage.findUserMusicFile(uid, trackId);
    if (!trackPath || !fs.existsSync(trackPath)) {
      res.status(404).json({ error: 'Music track not found.' });
      return;
    }

    const stat = await fsp.stat(trackPath);
    const ext = path.extname(trackPath).toLowerCase();
    const contentType =
      ext === '.wav'
        ? 'audio/wav'
        : ext === '.ogg'
          ? 'audio/ogg'
          : ext === '.m4a' || ext === '.aac'
            ? 'audio/mp4'
            : 'audio/mpeg';

    res.writeHead(200, {
      'Content-Length': stat.size,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=300',
    });
    fs.createReadStream(trackPath).pipe(res);
  });

  app.delete(
    '/api/music/:trackId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const trackId = String(req.params.trackId || '');
      if (!req.user || !isValidId(trackId)) {
        res.status(400).json({ error: 'Invalid track ID.' });
        return;
      }
      await storage.deleteMusicArtifacts(req.user.uid, trackId);
      res.json({ deleted: true, trackId });
    }
  );

  app.post(
    '/api/clips/:clipId/publish',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const clipId = String(req.params.clipId || '');
      if (!req.user || !isValidId(clipId)) {
        res.status(400).json({ error: 'Invalid clip ID.' });
        return;
      }

      const clipFilePath = await storage.findUserClipFile(req.user.uid, clipId);
      if (!clipFilePath) {
        res.status(404).json({ error: 'Rendered MP4 clip not found on server storage.' });
        return;
      }

      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      if (!title) {
        res.status(400).json({ error: 'YouTube video title is required.' });
        return;
      }

      const rawPrivacy = typeof req.body?.privacyStatus === 'string' ? req.body.privacyStatus : 'private';
      const privacyStatus: YouTubePrivacyStatus =
        rawPrivacy === 'public' || rawPrivacy === 'unlisted' ? rawPrivacy : 'private';
      const publishAtIso =
        typeof req.body?.publishAtIso === 'string' && req.body.publishAtIso.trim()
          ? req.body.publishAtIso.trim()
          : undefined;

      try {
        const thumbPath = await storage.findUserThumbnailFile(req.user.uid, clipId);
        const result = await uploadClipToYouTubeResumable({
          uid: req.user.uid,
          clipFilePath,
          thumbnailPath: thumbPath,
          title,
          description: typeof req.body?.description === 'string' ? req.body.description : '',
          tags: Array.isArray(req.body?.tags) ? req.body.tags.map(String) : ['Shorts'],
          privacyStatus,
          publishAtIso,
        });
        await recordPublishedClip(req.user.uid, {
          clipId,
          sourceKey: clipId,
          youtubeVideoId: result.youtubeVideoId,
          watchUrl: result.watchUrl,
          publishedAtMs: Date.now(),
        });
        res.json(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'YouTube upload failed.';
        res.status(400).json({ error: message });
      }
    }
  );

  app.get('/api/automation/settings', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const settings = await getAutomationSettings(req.user.uid);
    res.json(settings);
  });

  app.put('/api/automation/settings', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const updated = await saveAutomationSettings(req.user.uid, req.body || {});
    await updateUserScheduleSettings(req.user.uid, {
      dailyLimit: updated.dailyLimit,
      autoPublishPaused: !updated.autoPublishEnabled,
    }).catch(() => undefined);
    res.json(updated);
  });

  app.get('/api/automation/jobs', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const jobs = await listAutoPipelineJobs(req.user.uid);
    res.json({ jobs });
  });

  app.get('/api/automation/jobs/:jobId', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    const jobId = String(req.params.jobId || '');
    if (!req.user || !isValidId(jobId)) {
      res.status(400).json({ error: 'Invalid automation job ID.' });
      return;
    }
    const job = await getAutoPipelineJob(req.user.uid, jobId);
    if (!job) {
      res.status(404).json({ error: 'Automation job not found.' });
      return;
    }
    res.json(job);
  });

  app.post(
    '/api/automation/jobs/:videoId/start',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const videoId = String(req.params.videoId || '');
      if (!req.user || !isValidId(videoId)) {
        res.status(400).json({ error: 'Invalid video ID.' });
        return;
      }
      const diskPath = await storage.findUserVideoFile(req.user.uid, videoId);
      if (!diskPath) {
        res.status(404).json({ error: 'Source video file not found on server storage.' });
        return;
      }
      const job = await enqueueAutoPipelineForVideo({
        uid: req.user.uid,
        sourceVideoId: videoId,
        sourceVideoName: typeof req.body?.originalName === 'string' && req.body.originalName.trim()
          ? req.body.originalName.trim()
          : path.basename(diskPath),
        storage,
      });
      res.status(202).json(job);
    }
  );

  app.post(
    '/api/automation/jobs/:jobId/retry',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const jobId = String(req.params.jobId || '');
      if (!req.user || !isValidId(jobId)) {
        res.status(400).json({ error: 'Invalid job ID.' });
        return;
      }
      try {
        const retried = await retryAutoPipelineJob(req.user.uid, jobId, storage);
        res.json(retried);
      } catch (err) {
        res.status(404).json({ error: err instanceof Error ? err.message : 'Unable to retry automation job.' });
      }
    }
  );

  app.get('/api/schedules', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const state = await listUserSchedules(req.user.uid);
    res.json(state);
  });

  app.post('/api/schedules', requireFirebaseAuth, async (req: AuthenticatedRequest, res: Response) => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const scheduleId = typeof req.body?.scheduleId === 'string' ? req.body.scheduleId.trim() : '';
    const clipId = typeof req.body?.clipId === 'string' ? req.body.clipId.trim() : '';
    const scheduledFor = typeof req.body?.scheduledFor === 'string' ? req.body.scheduledFor.trim() : '';
    const timezone = typeof req.body?.timezone === 'string' ? req.body.timezone.trim() : 'Asia/Kolkata';

    if (!isValidId(scheduleId) || !isValidId(clipId) || !scheduledFor) {
      res.status(400).json({ error: 'Valid scheduleId, clipId, and scheduledFor timestamp are required.' });
      return;
    }

    const rawPrivacy = typeof req.body?.privacyStatus === 'string' ? req.body.privacyStatus : 'public';
    const privacyStatus: YouTubePrivacyStatus =
      rawPrivacy === 'private' || rawPrivacy === 'unlisted' ? rawPrivacy : 'public';

    const saved = await upsertServerScheduleItem({
      scheduleId,
      uid: req.user.uid,
      clipId,
      title: String(req.body?.title || 'CLIPFORGE AI Short').slice(0, 100),
      description: String(req.body?.description || '').slice(0, 2000),
      tags: Array.isArray(req.body?.tags) ? req.body.tags.map(String).slice(0, 20) : ['Shorts'],
      privacyStatus,
      scheduledFor,
      timezone,
      status: 'scheduled',
      updatedAt: new Date().toISOString(),
    });

    res.status(201).json(saved);
  });

  app.post(
    '/api/schedules/settings',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const updated = await updateUserScheduleSettings(req.user.uid, {
        dailyLimit: typeof req.body?.dailyLimit === 'number' ? req.body.dailyLimit : undefined,
        autoPublishPaused:
          typeof req.body?.autoPublishPaused === 'boolean' ? req.body.autoPublishPaused : undefined,
      });
      res.json(updated);
    }
  );

  app.post(
    '/api/schedules/:scheduleId/status',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const scheduleId = String(req.params.scheduleId || '');
      if (!req.user || !isValidId(scheduleId)) {
        res.status(400).json({ error: 'Invalid schedule ID.' });
        return;
      }
      const nextStatus = typeof req.body?.status === 'string' ? req.body.status : '';
      if (nextStatus !== 'scheduled' && nextStatus !== 'paused' && nextStatus !== 'cancelled') {
        res.status(400).json({ error: 'Status must be scheduled, paused, or cancelled.' });
        return;
      }
      try {
        const updated = await updateServerScheduleStatus(
          req.user.uid,
          scheduleId,
          nextStatus as ServerScheduleStatus
        );
        res.json(updated);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to update schedule.' });
      }
    }
  );

  app.delete(
    '/api/schedules/:scheduleId',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      const scheduleId = String(req.params.scheduleId || '');
      if (!req.user || !isValidId(scheduleId)) {
        res.status(400).json({ error: 'Invalid schedule ID.' });
        return;
      }
      await deleteServerScheduleItem(req.user.uid, scheduleId);
      res.json({ deleted: true, scheduleId });
    }
  );

  app.get(
    '/api/youtube/analytics',
    requireFirebaseAuth,
    async (req: AuthenticatedRequest, res: Response) => {
      if (!req.user) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const rawIds = typeof req.query.videoIds === 'string' ? req.query.videoIds : '';
      const videoIds = rawIds ? rawIds.split(',').map((s) => s.trim()).filter(Boolean) : [];
      try {
        const snapshot = await fetchYouTubeChannelAnalytics(req.user.uid, videoIds);
        res.json(snapshot);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to fetch YouTube analytics.';
        res.status(400).json({ error: message });
      }
    }
  );

  app.get('/api/youtube/auth-url', requireFirebaseAuth, handleYouTubeAuthUrl);
  app.get(['/api/youtube/callback', '/api/youtube/callback/'], handleYouTubeCallback);
  app.get('/api/youtube/status', requireFirebaseAuth, handleYouTubeStatus);
  app.post('/api/youtube/refresh', requireFirebaseAuth, handleYouTubeRefresh);
  app.post('/api/youtube/disconnect', requireFirebaseAuth, handleYouTubeDisconnect);

  // Return JSON 404 for unknown /api routes before SPA static fallback
  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('API Error:', err instanceof Error ? err.message : 'Unexpected server error');
    const message = err instanceof Error ? err.message : 'Internal server error.';
    res.status(500).json({ error: message });
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`CLIPFORGE AI studio server listening on http://0.0.0.0:${PORT}`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down CLIPFORGE AI gracefully...`);
    stopBackgroundScheduler();
    clearInterval(cleanupTimer);
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Failed to start CLIPFORGE AI server:', err);
  process.exit(1);
});
