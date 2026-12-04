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
import {
  getAutomationSettings,
  recordPublishedClip,
  saveAutomationSettings,
} from './server/publishGuard.ts';
import {
  deleteServerScheduleItem,
  listUserSchedules,
  startBackgroundScheduler,
  updateServerScheduleStatus,
  updateUserScheduleSettings,
  upsertServerScheduleItem,
  type ServerScheduleStatus,
} from './server/scheduler.ts';
import { createStorageProvider, LocalDiskStorage, sanitizeFilename } from './server/storage.ts';
import { fetchYouTubeChannelAnalytics, uploadClipToYouTubeResumable, type YouTubePrivacyStatus } from './server/youtubeApi.ts';
import {
  handleYouTubeAuthUrl,
  handleYouTubeCallback,
  handleYouTubeDisconnect,
  handleYouTubeRefresh,
  handleYouTubeStatus,
} from './server/youtubeOAuth.ts';

const PORT = 3000;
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

  const storage = createStorageProvider();
  await storage.ensureDirs();
  const tempUploadDir =
    storage instanceof LocalDiskStorage ? storage.tempRoot : path.resolve(process.cwd(), './uploads/.tmp');
  await fsp.mkdir(tempUploadDir, { recursive: true });

  const ffmpegAvailable = await checkFfmpegAvailable();

  app.use(express.json({ limit: '1mb' }));

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down.' },
  });

  const uploadLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Upload rate limit reached. Please try again in a few minutes.' },
  });

  app.use('/api', apiLimiter);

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

  app.get('/api/health', (_req, res) => {
    const youtubeClientIdConfigured = Boolean(process.env.YOUTUBE_CLIENT_ID?.trim());
    const youtubeClientSecretConfigured = Boolean(process.env.YOUTUBE_CLIENT_SECRET?.trim());
    const tokenEncryptionKeyConfigured = Boolean(process.env.TOKEN_ENCRYPTION_KEY?.trim());

    res.json({
      ok: true,
      storageProvider: storage.kind,
      ffmpegAvailable,
      maxUploadSizeMb: MAX_UPLOAD_MB,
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

    const thumbPath = storage.getThumbnailPath(uid, videoId);
    if (!fs.existsSync(thumbPath)) {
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

  // Phase 2: AI Highlight Detection & Clip Generation endpoints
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

      const maxClips = Math.min(8, Math.max(1, Number(req.body?.maxClips || 5)));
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

    const thumbPath = storage.getClipThumbnailPath(uid, clipId);
    if (!fs.existsSync(thumbPath)) {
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

  // Phase 3: Clip Editor re-rendering (9:16 framing, ASS subtitles, music ducking) & Frame Thumbnails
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

      try {
        const probe = await probeVideoFile(sourceVideoPath);
        const startTime = Math.max(0, Number(req.body?.startTime ?? 0));
        const requestedEnd = Number(req.body?.endTime ?? startTime + 30);
        const endTime = Math.min(probe.duration, Math.max(startTime + 2, requestedEnd));
        const duration = Math.round((endTime - startTime) * 10) / 10;

        const framingMode: VerticalFramingMode =
          req.body?.framingMode === 'blur_backdrop' ? 'blur_backdrop' : 'crop_center';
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
        const tempRenderPath = `${outputClipPath}.rendering.mp4`;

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

        const thumbPath = storage.getClipThumbnailPath(req.user.uid, clipId);
        const thumbAt = Number(req.body?.thumbnailTimestamp ?? Math.min(2, duration * 0.2));
        await extractFrameAtTimestamp(outputClipPath, thumbPath, thumbAt).catch(() => undefined);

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

  // Phase 4: AI Metadata Generation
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

  // Phase 3: Music Library Upload, Stream & Delete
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

  // Phase 4 & 5: Resumable YouTube Publishing & Background Scheduler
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
        const thumbPath = storage.getClipThumbnailPath(req.user.uid, clipId);
        const result = await uploadClipToYouTubeResumable({
          uid: req.user.uid,
          clipFilePath,
          thumbnailPath: fs.existsSync(thumbPath) ? thumbPath : null,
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

  // Full Autonomous Video-to-YouTube-Shorts Pipeline & Settings APIs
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

  // Phase 6: Real YouTube Analytics Endpoint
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

  // YouTube OAuth 2.0 endpoints
  app.get('/api/youtube/auth-url', requireFirebaseAuth, handleYouTubeAuthUrl);
  app.get(['/api/youtube/callback', '/api/youtube/callback/'], handleYouTubeCallback);
  app.get('/api/youtube/status', requireFirebaseAuth, handleYouTubeStatus);
  app.post('/api/youtube/refresh', requireFirebaseAuth, handleYouTubeRefresh);
  app.post('/api/youtube/disconnect', requireFirebaseAuth, handleYouTubeDisconnect);

  // Error handler for API routes
  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('API Error:', err);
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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CLIPFORGE AI studio server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start CLIPFORGE AI server:', err);
  process.exit(1);
});
