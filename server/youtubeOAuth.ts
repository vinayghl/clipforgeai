import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import { type AuthenticatedRequest, isValidId } from './auth.ts';
import { DATA_PATHS } from './paths.ts';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const YOUTUBE_CHANNELS_URL = 'https://www.googleapis.com/youtube/v3/channels';

export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];

async function parseJsonBodySafe<T>(resp: globalThis.Response, fallbackLabel: string): Promise<T> {
  const raw = await resp.text();
  try {
    return JSON.parse(raw) as T;
  } catch {
    const snippet = raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error(`${fallbackLabel} (HTTP ${resp.status}): ${snippet || 'Non-JSON response.'}`);
  }
}

function resolveStateSecret(): string {
  const explicit = process.env.OAUTH_STATE_SECRET?.trim();
  if (explicit) {
    return crypto.createHmac('sha256', 'clipforge-oauth-state-v1').update(explicit).digest('hex');
  }
  const encKey = process.env.TOKEN_ENCRYPTION_KEY?.trim();
  if (encKey) {
    return crypto.createHmac('sha256', 'clipforge-oauth-state-derived-v1').update(encKey).digest('hex');
  }
  return crypto.randomBytes(32).toString('hex');
}

const STATE_SECRET = resolveStateSecret();

interface PendingStateEntry {
  uid: string;
  exp: number;
}

let stateLock: Promise<void> = Promise.resolve();

function withStateLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = stateLock.then(fn, fn);
  stateLock = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function getStateLedgerPath(): string {
  return path.join(DATA_PATHS.tokenStoreDir, '.oauth_states.json');
}

async function readStateLedger(): Promise<Record<string, PendingStateEntry>> {
  const filePath = getStateLedgerPath();
  if (!fs.existsSync(filePath)) {
    return {};
  }
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, PendingStateEntry>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function writeStateLedger(ledger: Record<string, PendingStateEntry>): Promise<void> {
  await fsp.mkdir(DATA_PATHS.tokenStoreDir, { recursive: true });
  const filePath = getStateLedgerPath();
  const tmpPath = `${filePath}.tmp`;
  await fsp.writeFile(tmpPath, JSON.stringify(ledger), { encoding: 'utf8', mode: 0o600 });
  await fsp.rename(tmpPath, filePath);
}

function pruneStateLedger(ledger: Record<string, PendingStateEntry>, nowSec: number): Record<string, PendingStateEntry> {
  const clean: Record<string, PendingStateEntry> = {};
  for (const [nonce, entry] of Object.entries(ledger)) {
    if (entry && typeof entry.exp === 'number' && entry.exp >= nowSec) {
      clean[nonce] = entry;
    }
  }
  return clean;
}

export function getAllowedOrigins(): Set<string> {
  const allowed = new Set<string>();
  const appUrl = process.env.APP_URL?.trim();
  if (appUrl && appUrl !== 'MY_APP_URL') {
    try {
      allowed.add(new URL(appUrl).origin);
    } catch {
      // Ignore malformed APP_URL
    }
  }
  const extra = process.env.CORS_ORIGINS?.trim();
  if (extra) {
    for (const part of extra.split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      try {
        allowed.add(new URL(cleaned).origin);
      } catch {
        // Ignore malformed entry
      }
    }
  }
  return allowed;
}

export function isAllowedOriginUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isProduction = process.env.NODE_ENV === 'production';
    const isLocal = !isProduction && (host === 'localhost' || host === '127.0.0.1');
    const isRunApp = host.endsWith('.run.app');
    const isOnRender = host.endsWith('.onrender.com');
    const explicitlyAllowed = getAllowedOrigins().has(parsed.origin);

    if (!isRunApp && !isOnRender && !isLocal && !explicitlyAllowed) {
      return null;
    }
    const protocol = isRunApp || isOnRender ? 'https:' : parsed.protocol;
    return `${protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function resolveYouTubeRedirectUri(req?: Request): string {
  const isProduction = process.env.NODE_ENV === 'production';
  const explicit = process.env.YOUTUBE_REDIRECT_URI?.trim();
  if (explicit && !explicit.includes('localhost:8000')) {
    const explicitIsLocal = explicit.includes('localhost') || explicit.includes('127.0.0.1');
    if (!isProduction || !explicitIsLocal) {
      return explicit;
    }
  }

  // 1. Prefer validated browser origin query parameter when called from frontend
  const originQuery = typeof req?.query?.origin === 'string' ? req.query.origin : '';
  if (originQuery) {
    const validOrigin = isAllowedOriginUrl(originQuery);
    if (validOrigin) {
      return `${validOrigin}/api/youtube/callback`;
    }
  }

  // 2. Check Origin / Forwarded Host / Host headers on the incoming request
  const originHeader = typeof req?.headers?.origin === 'string' ? req.headers.origin : '';
  if (originHeader) {
    const validHeaderOrigin = isAllowedOriginUrl(originHeader);
    if (validHeaderOrigin) {
      return `${validHeaderOrigin}/api/youtube/callback`;
    }
  }

  const forwardedHostRaw = req?.headers['x-forwarded-host'];
  const forwardedHost = Array.isArray(forwardedHostRaw)
    ? forwardedHostRaw[0]
    : typeof forwardedHostRaw === 'string'
      ? forwardedHostRaw.split(',')[0].trim()
      : '';
  const hostHeader = forwardedHost || req?.get('host') || '';
  if (hostHeader) {
    const forwardedProtoRaw = req?.headers['x-forwarded-proto'];
    const forwardedProto = Array.isArray(forwardedProtoRaw)
      ? forwardedProtoRaw[0]
      : typeof forwardedProtoRaw === 'string'
        ? forwardedProtoRaw.split(',')[0].trim()
        : req?.protocol || 'https';
    const forceHttps = hostHeader.includes('.run.app') || hostHeader.includes('.onrender.com');
    const candidate = `${forceHttps ? 'https' : forwardedProto}://${hostHeader}`;
    const validFromHost = isAllowedOriginUrl(candidate);
    if (validFromHost && !hostHeader.startsWith('localhost:')) {
      return `${validFromHost}/api/youtube/callback`;
    }
  }

  // 3. Fall back to APP_URL injected by Render / Cloud Run / AI Studio
  const appUrl = process.env.APP_URL?.trim();
  if (appUrl && appUrl !== 'MY_APP_URL') {
    return `${appUrl.replace(/\/+$/, '')}/api/youtube/callback`;
  }

  // 4. Local Express port 3000 fallback (development only)
  if (!isProduction) {
    if (hostHeader) {
      return `http://${hostHeader}/api/youtube/callback`;
    }
    return 'http://localhost:3000/api/youtube/callback';
  }

  throw new Error(
    'Unable to determine production YouTube OAuth redirect URI. Set YOUTUBE_REDIRECT_URI or APP_URL on the server.'
  );
}

function deriveAesKey(): Buffer {
  const raw = process.env.TOKEN_ENCRYPTION_KEY?.trim() || '';
  if (!raw) {
    throw new Error(
      'TOKEN_ENCRYPTION_KEY is not configured. Set TOKEN_ENCRYPTION_KEY in server secrets/environment.'
    );
  }
  return crypto.createHash('sha256').update(raw, 'utf-8').digest();
}

function encryptToken(plaintext: string): string {
  const key = deriveAesKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptToken(payload: string): string {
  const key = deriveAesKey();
  const parts = payload.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted token payload.');
  }
  const [ivB64, tagB64, dataB64] = parts;
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

function getUserTokenFile(uid: string): string {
  if (!isValidId(uid)) {
    throw new Error('Invalid uid.');
  }
  const root = DATA_PATHS.tokenStoreDir;
  const resolved = path.resolve(root, `${uid}.enc.json`);
  if (!resolved.startsWith(root + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  return resolved;
}

async function createSignedState(uid: string, redirectUri: string, appOrigin?: string): Promise<string> {
  if (!isValidId(uid)) {
    throw new Error('Invalid uid.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + 600;
  const nonce = crypto.randomBytes(24).toString('base64url');

  await withStateLock(async () => {
    const ledger = pruneStateLedger(await readStateLedger(), nowSec);
    ledger[nonce] = { uid, exp };
    await writeStateLedger(ledger);
  });

  const safeOrigin = appOrigin ? isAllowedOriginUrl(appOrigin) || '' : '';
  const body = Buffer.from(
    JSON.stringify({ uid, nonce, exp, redirectUri, appOrigin: safeOrigin })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', STATE_SECRET).update(body).digest('hex');
  return `${body}.${sig}`;
}

export async function verifyAndConsumeState(
  state: string
): Promise<{ uid: string; redirectUri?: string; appOrigin?: string }> {
  if (!state || !state.includes('.')) {
    throw new Error('Missing or malformed OAuth state parameter.');
  }
  const lastDot = state.lastIndexOf('.');
  const body = state.slice(0, lastDot);
  const providedSig = state.slice(lastDot + 1);
  const expectedSig = crypto.createHmac('sha256', STATE_SECRET).update(body).digest('hex');

  const a = Buffer.from(providedSig, 'hex');
  const b = Buffer.from(expectedSig, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('Invalid OAuth state signature.');
  }

  let parsed: {
    uid?: string;
    nonce?: string;
    exp?: number;
    redirectUri?: string;
    appOrigin?: string;
  };
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Corrupted OAuth state payload.');
  }

  if (!parsed.uid || !isValidId(parsed.uid) || !parsed.nonce || !parsed.exp) {
    throw new Error('Corrupted OAuth state payload.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (parsed.exp < nowSec) {
    await withStateLock(async () => {
      const ledger = pruneStateLedger(await readStateLedger(), nowSec);
      delete ledger[parsed.nonce!];
      await writeStateLedger(ledger);
    });
    throw new Error('OAuth state has expired. Please restart authorization.');
  }

  const consumedEntry = await withStateLock(async () => {
    const ledger = pruneStateLedger(await readStateLedger(), nowSec);
    const entry = ledger[parsed.nonce!];
    if (entry) {
      delete ledger[parsed.nonce!];
      await writeStateLedger(ledger);
    }
    return entry;
  });

  if (!consumedEntry || consumedEntry.uid !== parsed.uid) {
    throw new Error('OAuth state nonce is unknown or already consumed.');
  }

  return {
    uid: parsed.uid,
    redirectUri: parsed.redirectUri,
    appOrigin: parsed.appOrigin,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendOAuthBridgeHtml(
  res: Response,
  ok: boolean,
  payload: Record<string, unknown>,
  targetOrigin?: string,
  statusCode = 200
): void {
  const title = ok ? 'YouTube Connected' : 'YouTube Connection Failed';
  const heading = ok ? 'YouTube Channel Connected' : 'YouTube Authorization Failed';
  const detail = ok
    ? `Connected channel: ${escapeHtml(String(payload.channelTitle || 'YouTube Channel'))}`
    : escapeHtml(String(payload.error || 'Authorization could not be completed.'));
  const safeJson = JSON.stringify(payload)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
  const validatedTarget = targetOrigin ? isAllowedOriginUrl(targetOrigin) : null;
  const safeOriginJson = JSON.stringify(validatedTarget || '').replace(/</g, '\\u003c');
  const messageType = ok ? 'YOUTUBE_OAUTH_SUCCESS' : 'YOUTUBE_OAUTH_ERROR';

  res.status(statusCode).type('html').send(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${title} — CLIPFORGE AI</title>
    <style>
      body { font-family: system-ui, -apple-system, sans-serif; background: #0b0d10; color: #f1f5f9;
             display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 24px; }
      .card { max-width: 440px; width: 100%; background: #12151b; border: 1px solid rgba(255,255,255,0.1);
               border-radius: 8px; padding: 24px; }
      h1 { font-size: 18px; margin: 0 0 8px; }
      p { font-size: 14px; color: #94a3b8; line-height: 1.5; margin: 0 0 16px; }
      button { background: #2563eb; color: #fff; border: 0; border-radius: 6px; padding: 8px 14px;
                font-size: 13px; cursor: pointer; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>${heading}</h1>
      <p>${detail}</p>
      <p id="fallback-note" style="font-size:12px;color:#64748b;display:none;">
        You can close this tab and return to CLIPFORGE AI — your channel status will refresh automatically.
      </p>
      <button onclick="window.close()">Close Window</button>
    </div>
    <script>
      (function () {
        var data = ${safeJson};
        var explicitOrigin = ${safeOriginJson};
        var targetOrigin = explicitOrigin || window.location.origin;
        if (window.opener && targetOrigin) {
          window.opener.postMessage({ type: "${messageType}", payload: data }, targetOrigin);
          window.close();
        } else {
          var note = document.getElementById("fallback-note");
          if (note) note.style.display = "block";
        }
      })();
    </script>
  </body>
</html>`);
}

function getOAuthCredentials(): { clientId: string; clientSecret: string } {
  const clientId = process.env.YOUTUBE_CLIENT_ID?.trim() || '';
  const clientSecret = process.env.YOUTUBE_CLIENT_SECRET?.trim() || '';
  if (!clientId || !clientSecret) {
    throw new Error(
      'YouTube OAuth is not configured. Set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in backend environment variables.'
    );
  }
  return { clientId, clientSecret };
}

interface StoredRecord {
  uid: string;
  encrypted_access_token: string;
  encrypted_refresh_token: string;
  expires_at: number;
  scope: string;
  status: 'connected' | 'token_expired';
  channel: {
    channelId: string;
    channelTitle: string;
    channelHandle?: string;
    thumbnailUrl?: string;
    subscriberCount?: number | null;
  };
  updated_at: number;
}

async function readStoredConnection(uid: string): Promise<StoredRecord | null> {
  const filePath = getUserTokenFile(uid);
  if (!fs.existsSync(filePath)) return null;
  const raw = await fsp.readFile(filePath, 'utf8');
  return JSON.parse(raw) as StoredRecord;
}

async function saveStoredConnection(
  uid: string,
  accessToken: string,
  refreshToken: string | undefined,
  expiresIn: number,
  scope: string,
  channel: StoredRecord['channel']
): Promise<StoredRecord> {
  await fsp.mkdir(DATA_PATHS.tokenStoreDir, { recursive: true });
  const filePath = getUserTokenFile(uid);
  const existing = await readStoredConnection(uid).catch(() => null);

  let encryptedRefresh: string;
  if (refreshToken) {
    encryptedRefresh = encryptToken(refreshToken);
  } else if (existing?.encrypted_refresh_token) {
    decryptToken(existing.encrypted_refresh_token);
    encryptedRefresh = existing.encrypted_refresh_token;
  } else {
    throw new Error(
      'Google did not return a refresh_token. Revoke prior access and re-authorize with consent.'
    );
  }

  const record: StoredRecord = {
    uid,
    encrypted_access_token: encryptToken(accessToken),
    encrypted_refresh_token: encryptedRefresh,
    expires_at: Math.floor(Date.now() / 1000) + Math.max(60, expiresIn),
    scope,
    status: 'connected',
    channel,
    updated_at: Math.floor(Date.now() / 1000),
  };
  await fsp.writeFile(filePath, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
  return record;
}

export async function handleYouTubeAuthUrl(req: AuthenticatedRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  try {
    const { clientId } = getOAuthCredentials();
    deriveAesKey();
    const redirectUri = resolveYouTubeRedirectUri(req);
    const originQuery = typeof req.query?.origin === 'string' ? req.query.origin : '';
    const appOrigin = originQuery || (typeof req.headers.origin === 'string' ? req.headers.origin : '');
    const state = await createSignedState(req.user.uid, redirectUri, appOrigin);
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: YOUTUBE_SCOPES.join(' '),
      access_type: 'offline',
      include_granted_scopes: 'true',
      prompt: 'consent',
      state,
    });
    res.json({
      authUrl: `${GOOGLE_AUTH_URL}?${params.toString()}`,
      redirectUri,
      scopes: YOUTUBE_SCOPES,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'YouTube OAuth configuration error.';
    res.status(503).json({ error: message });
  }
}

export async function handleYouTubeCallback(req: Request, res: Response): Promise<void> {
  const error = typeof req.query.error === 'string' ? req.query.error : '';
  const errorDesc = typeof req.query.error_description === 'string' ? req.query.error_description : '';
  if (error) {
    sendOAuthBridgeHtml(res, false, { error: errorDesc || `Google OAuth returned: ${error}` }, undefined, 400);
    return;
  }

  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (!code || !state) {
    sendOAuthBridgeHtml(
      res,
      false,
      { error: "Missing required 'code' or 'state' query parameters from Google OAuth." },
      undefined,
      400
    );
    return;
  }

  let appOrigin: string | undefined;
  try {
    const verified = await verifyAndConsumeState(state);
    const { uid, redirectUri: stateRedirectUri } = verified;
    appOrigin = verified.appOrigin;
    const { clientId, clientSecret } = getOAuthCredentials();
    const redirectUri = stateRedirectUri || resolveYouTubeRedirectUri(req);

    const tokenResp = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });

    const tokenJson = await parseJsonBodySafe<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    }>(tokenResp, 'Google OAuth token exchange failed');

    if (!tokenResp.ok || !tokenJson.access_token) {
      throw new Error(
        `${tokenJson.error || 'token_exchange_failed'}: ${
          tokenJson.error_description || 'Failed to exchange OAuth authorization code.'
        }`
      );
    }

    const channelResp = await fetch(`${YOUTUBE_CHANNELS_URL}?part=snippet,statistics&mine=true`, {
      headers: { Authorization: `Bearer ${tokenJson.access_token}` },
    });
    const channelJson = await parseJsonBodySafe<{
      items?: Array<{
        id?: string;
        snippet?: {
          title?: string;
          customUrl?: string;
          thumbnails?: {
            high?: { url?: string };
            medium?: { url?: string };
            default?: { url?: string };
          };
        };
        statistics?: {
          subscriberCount?: string;
          hiddenSubscriberCount?: boolean;
        };
      }>;
      error?: { message?: string };
    }>(channelResp, 'YouTube channel lookup failed');

    if (!channelResp.ok) {
      throw new Error(channelJson.error?.message || 'Unable to query YouTube Data API v3.');
    }

    const ch = channelJson.items?.[0];
    if (!ch?.id) {
      throw new Error('No YouTube channel was found on the authorized Google account.');
    }

    const thumbUrl =
      ch.snippet?.thumbnails?.high?.url ||
      ch.snippet?.thumbnails?.medium?.url ||
      ch.snippet?.thumbnails?.default?.url ||
      '';

    const channelSummary: StoredRecord['channel'] = {
      channelId: ch.id,
      channelTitle: ch.snippet?.title || 'YouTube Channel',
      channelHandle: ch.snippet?.customUrl || '',
      thumbnailUrl: thumbUrl,
      subscriberCount:
        ch.statistics && !ch.statistics.hiddenSubscriberCount && ch.statistics.subscriberCount
          ? Number(ch.statistics.subscriberCount)
          : null,
    };

    await saveStoredConnection(
      uid,
      tokenJson.access_token,
      tokenJson.refresh_token,
      Number(tokenJson.expires_in || 3600),
      tokenJson.scope || YOUTUBE_SCOPES.join(' '),
      channelSummary
    );

    sendOAuthBridgeHtml(res, true, { connected: true, ...channelSummary }, appOrigin, 200);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'OAuth callback failed.';
    sendOAuthBridgeHtml(res, false, { error: message }, appOrigin, 400);
  }
}

export async function handleYouTubeStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const configured = Boolean(
    process.env.YOUTUBE_CLIENT_ID?.trim() &&
      process.env.YOUTUBE_CLIENT_SECRET?.trim() &&
      process.env.TOKEN_ENCRYPTION_KEY?.trim()
  );

  const stored = await readStoredConnection(req.user.uid).catch(() => null);
  let redirectUri = '';
  try {
    redirectUri = resolveYouTubeRedirectUri(req);
  } catch {
    redirectUri = '';
  }

  res.json({
    configured,
    redirectUri,
    ...(process.env.NODE_ENV !== 'production'
      ? { fastapiLocalRedirectUri: 'http://localhost:8000/api/youtube/callback' }
      : {}),
    connected: stored?.status === 'connected',
    status: stored?.status || 'disconnected',
    channel: stored?.channel || null,
    hasRefreshToken: Boolean(stored?.encrypted_refresh_token),
    expiresAt: stored?.expires_at || null,
    scope: stored?.scope || '',
  });
}

export async function handleYouTubeRefresh(req: AuthenticatedRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  try {
    const { clientId, clientSecret } = getOAuthCredentials();
    const stored = await readStoredConnection(req.user.uid);
    if (!stored) {
      res.status(404).json({ error: 'No connected YouTube account found.' });
      return;
    }

    const refreshToken = decryptToken(stored.encrypted_refresh_token);
    const resp = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }),
    });

    const payload = await parseJsonBodySafe<{
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    }>(resp, 'YouTube token refresh failed');

    if (!resp.ok || !payload.access_token) {
      if (payload.error === 'invalid_grant') {
        stored.status = 'token_expired';
        await fsp.writeFile(getUserTokenFile(req.user.uid), JSON.stringify(stored, null, 2), {
          encoding: 'utf8',
          mode: 0o600,
        });
      }
      res.status(400).json({
        error: `${payload.error || 'refresh_failed'}: ${
          payload.error_description || 'Unable to refresh access token.'
        }`,
      });
      return;
    }

    const updated = await saveStoredConnection(
      req.user.uid,
      payload.access_token,
      payload.refresh_token,
      Number(payload.expires_in || 3600),
      payload.scope || stored.scope,
      stored.channel
    );

    res.json({
      connected: true,
      status: updated.status,
      channel: updated.channel,
      hasRefreshToken: true,
      expiresAt: updated.expires_at,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to refresh YouTube token.';
    res.status(500).json({ error: message });
  }
}

export async function handleYouTubeDisconnect(req: AuthenticatedRequest, res: Response): Promise<void> {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }

  const stored = await readStoredConnection(req.user.uid).catch(() => null);
  if (stored) {
    try {
      const tokenToRevoke = decryptToken(stored.encrypted_refresh_token);
      await fetch(`${GOOGLE_REVOKE_URL}?token=${encodeURIComponent(tokenToRevoke)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }).catch(() => undefined);
    } catch {
      // Proceed to delete local encrypted token file even if decryption key changed
    }
    await fsp.rm(getUserTokenFile(req.user.uid), { force: true });
  }

  res.json({ connected: false, status: 'disconnected' });
}

export async function isYouTubeChannelConnected(uid: string): Promise<boolean> {
  if (!isValidId(uid)) return false;
  const stored = await readStoredConnection(uid).catch(() => null);
  return Boolean(stored && stored.status === 'connected');
}

export async function getValidYouTubeAccessToken(uid: string): Promise<{
  accessToken: string;
  channelId: string;
  channelTitle: string;
}> {
  if (!isValidId(uid)) {
    throw new Error('Invalid uid.');
  }

  const stored = await readStoredConnection(uid);
  if (!stored || stored.status !== 'connected') {
    throw new Error('YouTube channel is not connected. Connect your channel in YouTube Manager first.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (stored.expires_at > nowSec + 90) {
    return {
      accessToken: decryptToken(stored.encrypted_access_token),
      channelId: stored.channel.channelId,
      channelTitle: stored.channel.channelTitle,
    };
  }

  const { clientId, clientSecret } = getOAuthCredentials();
  const refreshToken = decryptToken(stored.encrypted_refresh_token);

  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });

  const payload = await parseJsonBodySafe<{
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  }>(resp, 'YouTube token refresh failed');

  if (!resp.ok || !payload.access_token) {
    if (payload.error === 'invalid_grant') {
      stored.status = 'token_expired';
      await fsp.writeFile(getUserTokenFile(uid), JSON.stringify(stored, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
    }
    throw new Error(
      payload.error_description || 'Your YouTube authorization expired. Please reconnect your channel.'
    );
  }

  const updated = await saveStoredConnection(
    uid,
    payload.access_token,
    payload.refresh_token,
    Number(payload.expires_in || 3600),
    payload.scope || stored.scope,
    stored.channel
  );

  return {
    accessToken: payload.access_token,
    channelId: updated.channel.channelId,
    channelTitle: updated.channel.channelTitle,
  };
}
