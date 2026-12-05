# CLIPFORGE AI

**One video. Multiple clips. Zero repetitive work.**

CLIPFORGE AI is an automated YouTube Shorts creation and publishing studio. Upload a long-form video to extract speech transcripts, detect viral highlights, render vertical 1080×1920 9:16 clips with dynamic subtitles and ducked background music, generate SEO metadata, and publish directly to your connected YouTube channel.

## Architecture

- **Frontend**: React 19, Vite, TypeScript, Tailwind CSS v4, React Router
- **Authentication & Metadata Store**: Firebase Authentication (Google Sign-In) & Cloud Firestore (strict owner-only rules; never stores video binaries or OAuth tokens)
- **Production Server & Media Engine**: Express (`server.ts`) honoring `process.env.PORT` with Firebase ID token verification, strict origin CORS, disk/S3 storage adapters, FFmpeg concurrency semaphores, single-pass Gemini audio transcription with disk analysis caching, AES-256-GCM YouTube token encryption, and resumable YouTube Data API v3 publishing
- **Optional Python FastAPI + Celery Parity**: `backend/` and `worker/` + `docker-compose.yml`

## Production Deployment (Render)

1. Configure `render.yaml` or set Environment Variables in Render Dashboard (`NODE_ENV=production`, `APP_URL=https://clipforgeai-a06v.onrender.com`, `YOUTUBE_REDIRECT_URI=https://clipforgeai-a06v.onrender.com/api/youtube/callback`, `GEMINI_API_KEY`, `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY`, `MEDIA_SIGNING_SECRET`, `OAUTH_STATE_SECRET`, and either `STORAGE_PROVIDER=s3` + R2/S3 keys or `RENDER_DISK_PATH=/var/data`).
2. Add your production domain (`clipforgeai-a06v.onrender.com`) to **Firebase Console → Authentication → Settings → Authorized domains**.
3. Add `https://clipforgeai-a06v.onrender.com/api/youtube/callback` to **Google Cloud Console → APIs & Services → Credentials → Authorized redirect URIs**.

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
