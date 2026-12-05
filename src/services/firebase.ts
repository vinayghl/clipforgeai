import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  browserLocalPersistence,
  browserSessionPersistence,
  getAuth,
  GoogleAuthProvider,
  setPersistence,
} from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import rawConfig from '../../firebase-applet-config.json';

const overrideProjectId = import.meta.env.VITE_FIREBASE_PROJECT_ID?.trim() || '';
const isCustomFirebaseProject = Boolean(overrideProjectId && overrideProjectId !== rawConfig.projectId);

const firebaseConfig = isCustomFirebaseProject
  ? {
      apiKey: import.meta.env.VITE_FIREBASE_API_KEY?.trim() || '',
      authDomain:
        import.meta.env.VITE_FIREBASE_AUTH_DOMAIN?.trim() || `${overrideProjectId}.firebaseapp.com`,
      projectId: overrideProjectId,
      storageBucket:
        import.meta.env.VITE_FIREBASE_STORAGE_BUCKET?.trim() ||
        `${overrideProjectId}.firebasestorage.app`,
      appId: import.meta.env.VITE_FIREBASE_APP_ID?.trim() || '',
      ...(import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim()
        ? { messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID.trim() }
        : {}),
    }
  : {
      ...rawConfig,
      apiKey: import.meta.env.VITE_FIREBASE_API_KEY?.trim() || rawConfig.apiKey,
      authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN?.trim() || rawConfig.authDomain,
      projectId: overrideProjectId || rawConfig.projectId,
      storageBucket:
        import.meta.env.VITE_FIREBASE_STORAGE_BUCKET?.trim() || rawConfig.storageBucket,
      appId: import.meta.env.VITE_FIREBASE_APP_ID?.trim() || rawConfig.appId,
    };

const explicitDatabaseId = import.meta.env.VITE_FIREBASE_DATABASE_ID?.trim() || '';
const databaseId = isCustomFirebaseProject
  ? explicitDatabaseId || undefined
  : explicitDatabaseId || rawConfig.firestoreDatabaseId;

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const db = databaseId ? getFirestore(app, databaseId) : getFirestore(app);
export const auth = getAuth(app);
export const activeFirebaseProjectId = firebaseConfig.projectId;

// Persist sessions locally in production, falling back gracefully if third-party storage is restricted in iframes
void setPersistence(auth, browserLocalPersistence).catch(() =>
  setPersistence(auth, browserSessionPersistence).catch(() => undefined)
);

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}

void testConnection();
