import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';
import { type AuthenticatedRequest, isValidId } from './auth.ts';

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const YOUTUBE_CHANNELS_URL = 'https://www.googleapis.com/youtube/v3/channels';

export const YOUTUBE_SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.readonly',
  'https://www.googleapis.com/auth/yt-analytics.readonly',
];

const STATE_SECRET =
  process.env.OAUTH_STATE_SECRET?.trim() ||
  process.env.TOKEN_ENCRYPTION_KEY?.trim() ||
  crypto.randomBytes(32).toString('hex');

const TOKEN_STORE_DIR = path.resolve(process.cwd(), process.env.TOKEN_STORE_DIR || './data/youtube_tokens');

interface PendingStateEntry {
  uid: string;
  exp: number;
}

const pendingStates = new Map<string, PendingStateEntry>();

function pruneStates(nowSec: number): void {
  for (const [nonce, entry] of pendingStates.entries()) {
    if (entry.exp < nowSec) {
      pendingStates.delete(nonce);
    }
  }
}

function isAllowedOriginUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isLocal = host === 'localhost' || host === '127.0.0.1';
    const isRunApp = host.endsWith('.run.app');
    let matchesAppUrl = false;
    const appUrl = process.env.APP_URL?.trim();
    if (appUrl && appUrl !== 'MY_APP_URL') {
      try {
        matchesAppUrl = new URL(appUrl).host.toLowerCase() === parsed.host.toLowerCase();
      } catch {
        matchesAppUrl = false;
      }
    }
    if (!isRunApp && !isLocal && !matchesAppUrl) {
      return null;
    }
    const protocol = isRunApp ? 'https:' : parsed.protocol;
    return `${protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export function resolveYouTubeRedirectUri(req?: Request): string {
  const explicit = process.env.YOUTUBE_REDIRECT_URI?.trim();
  if (explicit && !explicit.includes('localhost:8000')) {
    return explicit;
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
    const candidate = `${hostHeader.includes('.run.app') ? 'https' : forwardedProto}://${hostHeader}`;
    const validFromHost = isAllowedOriginUrl(candidate);
    if (validFromHost && !hostHeader.startsWith('localhost:')) {
      return `${validFromHost}/api/youtube/callback`;
    }
  }

  // 3. Fall back to APP_URL injected by Cloud Run / AI Studio
  const appUrl = process.env.APP_URL?.trim();
  if (appUrl && appUrl !== 'MY_APP_URL') {
    return `${appUrl.replace(/\/+$/, '')}/api/youtube/callback`;
  }

  // 4. Local Express port 3000 fallback
  if (hostHeader) {
    return `http://${hostHeader}/api/youtube/callback`;
  }
  return 'http://localhost:3000/api/youtube/callback';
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
  const resolved = path.resolve(TOKEN_STORE_DIR, `${uid}.enc.json`);
  if (!resolved.startsWith(TOKEN_STORE_DIR + path.sep)) {
    throw new Error('Path traversal rejected.');
  }
  return resolved;
}

function createSignedState(uid: string, redirectUri: string): string {
  if (!isValidId(uid)) {
    throw new Error('Invalid uid.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  pruneStates(nowSec);

  const exp = nowSec + 600;
  const nonce = crypto.randomBytes(24).toString('base64url');
  pendingStates.set(nonce, { uid, exp });

  const body = Buffer.from(JSON.stringify({ uid, nonce, exp, redirectUri })).toString('base64url');
  const sig = crypto.createHmac('sha256', STATE_SECRET).update(body).digest('hex');
  return `${body}.${sig}`;
}

function verifyAndConsumeState(state: string): { uid: string; redirectUri?: string } {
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

  const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
    uid?: string;
    nonce?: string;
    exp?: number;
    redirectUri?: string;
  };
  if (!parsed.uid || !isValidId(parsed.uid) || !parsed.nonce || !parsed.exp) {
    throw new Error('Corrupted OAuth state payload.');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  pruneStates(nowSec);
  if (parsed.exp < nowSec) {
    pendingStates.delete(parsed.nonce);
    throw new Error('OAuth state has expired. Please restart authorization.');
  }

  const entry = pendingStates.get(parsed.nonce);
  pendingStates.delete(parsed.nonce);
  if (!entry || entry.uid !== parsed.uid) {
    throw new Error('OAuth state nonce is unknown or already consumed.');
  }

  return { uid: parsed.uid, redirectUri: parsed.redirectUri };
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
        if (window.opener) {
          window.opener.postMessage({ type: "${messageType}", payload: data }, "*");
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
      'YouTube OAuth is not configured. Set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in Settings > Secrets.'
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
  await fsp.mkdir(TOKEN_STORE_DIR, { recursive: true });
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
    const state = createSignedState(req.user.uid, redirectUri);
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
    sendOAuthBridgeHtml(res, false, { error: errorDesc || `Google OAuth returned: ${error}` }, 400);
    return;
  }

  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (!code || !state) {
    sendOAuthBridgeHtml(
      res,
      false,
      { error: "Missing required 'code' or 'state' query parameters from Google OAuth." },
      400
    );
    return;
  }

  try {
    const { uid, redirectUri: stateRedirectUri } = verifyAndConsumeState(state);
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

    const tokenJson = (await tokenResp.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    };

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
    const channelJson = (await channelResp.json()) as {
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
    };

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

    sendOAuthBridgeHtml(res, true, {
      connected: true,
      ...channelSummary,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'OAuth callback failed.';
    sendOAuthBridgeHtml(res, false, { error: message }, 400);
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
  res.json({
    configured,
    redirectUri: resolveYouTubeRedirectUri(req),
    fastapiLocalRedirectUri: 'http://localhost:8000/api/youtube/callback',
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

    const payload = (await resp.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    };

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

  const payload = (await resp.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error?: string;
    error_description?: string;
  };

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
