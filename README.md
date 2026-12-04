# CLIPFORGE AI

**One video. Multiple clips. Zero repetitive work.**

CLIPFORGE AI is an AI-powered YouTube video repurposing and automatic publishing studio.

## Phase 1 Architecture

- **Frontend**: React 19, Vite, TypeScript, Tailwind CSS v4, React Router, Lucide Icons
- **Auth & Metadata Store**: Firebase Authentication (Google Sign-In) & Cloud Firestore (metadata, jobs, settings, logs — never stores video binaries)
- **Live Server & Media Engine**: Express (`server.ts`) on port `3000` with Firebase ID token verification, rate limiting, streaming disk uploads (`multer`), `StorageProvider` abstraction (`LocalDiskStorage` + `S3StorageAdapter`), `ffprobe` metadata extraction, `ffmpeg` preview thumbnail generation, and HTTP 206 byte-range video streaming
- **Optional Python FastAPI + Celery Parity**: `backend/` and `worker/` + `docker-compose.yml` for containerized Python/Redis deployment in Phases 2–5

## Environment Variables

See `.env.example`:
- `GEMINI_API_KEY`: Server-side Gemini API key (Phases 2–3)
- `APP_URL`: Public application URL
- `STORAGE_PROVIDER`: `local` (default) or `s3`
- `UPLOAD_DIR`, `PROCESSED_DIR`, `THUMBNAILS_DIR`, `MUSIC_DIR`, `MAX_UPLOAD_SIZE_MB`
- `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (when `STORAGE_PROVIDER=s3`)
- `REDIS_URL`, `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REDIRECT_URI`, `TOKEN_ENCRYPTION_KEY` (Phases 2–5)

## Running Locally

```bash
npm install
npm run dev
```

For production build:

```bash
npm run build
npm start
```
