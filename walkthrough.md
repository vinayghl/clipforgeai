# Security Summary

Production audit, security hardening, persistence alignment, and resource-efficiency upgrades completed for **ClipForge AI** (`https://clipforgeai-a06v.onrender.com`).

## Key Protections Implemented

1. **Private Credentials & Client Bundle Isolation**
   - Removed reliance on committed runtime secrets and sanitized `.env.example` with placeholder values only.
   - Added secret and service-account key exclusions (`*firebase-adminsdk*.json`, `*serviceAccount*.json`, `*.pem`, `*.key`, `.env.*`, runtime media directories) to `.gitignore`.
   - Verified `GEMINI_API_KEY`, `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `TOKEN_ENCRYPTION_KEY`, `MEDIA_SIGNING_SECRET`, `OAUTH_STATE_SECRET`, and `S3_SECRET_ACCESS_KEY` remain exclusively on the backend and absent from `src/` and built `dist/` bundles.
   - Derived `MEDIA_SECRET` in `server/auth.ts` from `MEDIA_SIGNING_SECRET` (or `TOKEN_ENCRYPTION_KEY` domain-separated HMAC) so signed media URLs stay valid across worker/instance restarts.

2. **YouTube OAuth 2.0 & CORS Hardening**
   - Replaced ephemeral in-memory OAuth state tracking with disk-persisted, mutex-protected, single-use anti-CSRF nonces (`DATA_PATHS.tokenStoreDir/.oauth_states.json`) in `server/youtubeOAuth.ts` (and `backend/app/services/youtube_oauth.py`).
   - Added explicit origin allowlist validation (`isAllowedOriginUrl`) supporting `https://clipforgeai-a06v.onrender.com`, `APP_URL`, `CORS_ORIGINS`, and `.onrender.com` while blocking arbitrary third-party origins (`403`) and `localhost` origins in `NODE_ENV=production` unless explicitly allowlisted.
   - Scoped the OAuth popup `window.opener.postMessage` `targetOrigin` to the validated requesting origin instead of `'*'`, and suppressed localhost redirect diagnostics in production.
   - Updated default redirect URI resolution to use `YOUTUBE_REDIRECT_URI` or `${APP_URL}/api/youtube/callback` (`https://clipforgeai-a06v.onrender.com/api/youtube/callback`).

3. **Firebase Authentication & Firestore Rules**
   - Added `getApps()` singleton guard, `VITE_FIREBASE_*` overrides, and explicit `browserLocalPersistence` (with `browserSessionPersistence` fallback) in `src/services/firebase.ts`.
   - Added `getRedirectResult`, top-level `signInWithRedirect` popup-blocked fallback, and actionable unauthorized-domain errors referencing `clipforgeai-a06v.onrender.com` in `src/hooks/useAuth.tsx`.
   - Prioritized `FIREBASE_PROJECT_ID` in `server/auth.ts` and `backend/app/main.py` before falling back to `firebase-applet-config.json`.
   - Validated `firestore.rules` with `@firebase/eslint-plugin-security-rules` (0 errors).

4. **Persistent Storage, Concurrency & Resource Efficiency**
   - Replaced stubbed S3 storage in `server/storage.ts` with `@aws-sdk/client-s3` (`PutObjectCommand`, `GetObjectCommand`, `ListObjectsV2Command`, `DeleteObjectCommand`, `DeleteObjectsCommand`) supporting Cloudflare R2 / S3 as well as persistent disk mounting (`RENDER_DISK_PATH` / `DATA_DIR` via `server/paths.ts` and `worker/celery_worker.py`).
   - Bounded concurrent FFmpeg renders and AI pipeline runs via `ffmpegSemaphore` / `pipelineSemaphore` (`server/resourceLimiter.ts`), constrained `-threads`, added `-max_muxing_queue_size 1024`, and cleaned up partial/temporary files on error and after processing.
   - Reduced Gemini payload consumption via disk transcript/highlight caching (`DATA_PATHS.cacheDir`) and single-pass timestamped transcription fallback (`server/geminiPipeline.ts`), and added exponential backoff on chunked YouTube uploads (`server/youtubeApi.ts`).
   - Eliminated idle 3-second polling and redundant Firestore writes in `src/hooks/useStudioData.tsx`, `src/services/firestoreService.ts`, and `server/scheduler.ts`.

---

## PoC Verification

All checks below ran locally against the updated codebase and dev server on `http://127.0.0.1:3000`:

1. **TypeScript Compile & Lint Check (`compile_applet` + `lint_applet`)**
   - `npx tsc --noEmit` -> Exit code `0` (0 errors).
   - Vite production build (`npm run build`) -> Exit code `0`, output generated cleanly in `dist/`.

2. **Firestore Security Rules & Python Parity Check**
   - `npx eslint firestore.rules` -> Exit code `0`.
   - `python3 -m py_compile backend/app/main.py backend/app/services/youtube_oauth.py worker/celery_worker.py` -> Exit code `0`.

3. **Health Endpoint & Secret Redaction Check**
   - `GET http://127.0.0.1:3000/api/health` -> HTTP `200` JSON:
     `{"ok":true,"storageProvider":"local","ffmpegAvailable":true,"maxUploadSizeMb":2048,"firebaseConfigured":true,"youtubeOAuthConfigured":true,"youtubeSecrets":{"clientId":true,"clientSecret":true,"encryptionKey":true},"geminiConfigured":true}`
   - `grep -rnE 'GOCSPX-|AIzaSy[0-9A-Za-z_-]{33}|-----BEGIN PRIVATE KEY-----' server src backend worker .env.example render.yaml` -> Exit cleanly with zero hardcoded private keys found.
   - `grep -rnE 'GOCSPX|YOUTUBE_CLIENT_SECRET|TOKEN_ENCRYPTION_KEY|S3_SECRET_ACCESS_KEY|BEGIN PRIVATE KEY' src dist` -> Zero matches in frontend source or production bundle.

4. **CORS & Auth Boundary Verification**
   - `OPTIONS /api/health` with `Origin: https://clipforgeai-a06v.onrender.com` -> HTTP `204`, `Access-Control-Allow-Origin: https://clipforgeai-a06v.onrender.com`, `Vary: Origin`.
   - `OPTIONS /api/health` with `Origin: https://evil.example.com` -> HTTP `403`, no `Access-Control-Allow-Origin` header.
   - Unauthenticated `GET /api/automation/jobs`, `GET /api/youtube/status`, `POST /api/videos/vid_test/inspect` -> HTTP `401`.
   - Unknown API route `GET /api/nonexistent_route_check` -> HTTP `404` `application/json` `{"error":"API route not found."}`.

5. **OAuth State, Signed Media Tokens & Path Traversal Checks**
   - `GET /api/youtube/callback?code=fake&state=tampered.state.value` -> HTTP `400`, rejected with `Invalid OAuth state signature`.
   - `verifyAndConsumeState('tampered.state.value')` -> Rejected invalid signature cleanly.
   - `createMediaToken` / `verifyMediaToken`: Valid token accepted for matching `videoId`; rejected for mismatched `videoId`, expired token, and tampered signature.
   - `LocalDiskStorage.resolveStoragePath('../etc/passwd')` -> Threw path traversal rejection.
   - Under `NODE_ENV=production APP_URL=https://clipforgeai-a06v.onrender.com`, `isAllowedOriginUrl('https://clipforgeai-a06v.onrender.com')` returned allowed origin while `http://localhost:3000` returned `null`.

> Note: End-to-end live Google Sign-In on `https://clipforgeai-a06v.onrender.com`, live YouTube Data API OAuth consent/upload, and live S3/R2 remote upload require completing the manual Firebase Authorized Domain setting, Google Cloud OAuth Redirect URI configuration, and Render Environment Variables listed in the deployment summary.
