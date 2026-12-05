import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
}

const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
let projectId = process.env.FIREBASE_PROJECT_ID?.trim() || '';

if (!projectId && fs.existsSync(configPath)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf-8')) as FirebaseAppletConfig;
    if (parsed.projectId && parsed.projectId !== 'remixed-project-id') {
      projectId = parsed.projectId;
    }
  } catch (err) {
    console.error('Failed to read firebase-applet-config.json:', err);
  }
}

const adminApp = projectId
  ? getApps().length > 0
    ? getApp()
    : initializeApp({ projectId })
  : null;

function resolveMediaSecret(): string {
  const explicit = process.env.MEDIA_SIGNING_SECRET?.trim();
  if (explicit) {
    return crypto.createHmac('sha256', 'clipforge-media-v1').update(explicit).digest('hex');
  }
  const fallbackKey = process.env.TOKEN_ENCRYPTION_KEY?.trim();
  if (fallbackKey) {
    return crypto.createHmac('sha256', 'clipforge-media-derived-v1').update(fallbackKey).digest('hex');
  }
  return crypto.randomBytes(32).toString('hex');
}

const MEDIA_SECRET = resolveMediaSecret();

export function getConfiguredFirebaseProjectId(): string {
  return projectId;
}

export interface AuthenticatedUser {
  uid: string;
  email: string | null;
  emailVerified: boolean;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthenticatedUser;
}

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export function isValidId(value: string): boolean {
  return SAFE_ID_REGEX.test(value);
}

export async function verifyBearerToken(authHeader?: string): Promise<AuthenticatedUser | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken || !adminApp) {
    return null;
  }
  try {
    const decoded = await getAuth(adminApp).verifyIdToken(idToken);
    return {
      uid: decoded.uid,
      email: decoded.email ?? null,
      emailVerified: Boolean(decoded.email_verified),
    };
  } catch {
    return null;
  }
}

export async function requireFirebaseAuth(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  const user = await verifyBearerToken(req.headers.authorization);
  if (!user) {
    res.status(401).json({ error: 'Authentication required. Please sign in with Google.' });
    return;
  }
  if (!isValidId(user.uid)) {
    res.status(403).json({ error: 'Invalid user identifier.' });
    return;
  }
  req.user = user;
  next();
}

export function createMediaToken(uid: string, videoId: string, ttlSeconds = 3600): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${uid}:${videoId}:${exp}`;
  const sig = crypto.createHmac('sha256', MEDIA_SECRET).update(payload).digest('hex');
  return Buffer.from(`${payload}:${sig}`).toString('base64url');
}

export function verifyMediaToken(
  token: string,
  expectedVideoId: string
): { uid: string; videoId: string } | null {
  try {
    const decoded = Buffer.from(token, 'base64url').toString('utf-8');
    const parts = decoded.split(':');
    if (parts.length !== 4) {
      return null;
    }
    const [uid, videoId, expStr, providedSig] = parts;
    if (!isValidId(uid) || !isValidId(videoId) || videoId !== expectedVideoId) {
      return null;
    }
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Math.floor(Date.now() / 1000) > exp) {
      return null;
    }
    const expectedSig = crypto
      .createHmac('sha256', MEDIA_SECRET)
      .update(`${uid}:${videoId}:${expStr}`)
      .digest('hex');
    const a = Buffer.from(providedSig, 'hex');
    const b = Buffer.from(expectedSig, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }
    return { uid, videoId };
  } catch {
    return null;
  }
}
