/**
 * CLIPFORGE AI — Firestore Rules Security Verification Matrix (Phase 0 TDD)
 * Verifies that all "Dirty Dozen" adversarial payloads are rejected by firestore.rules.
 * Run against Firebase Emulator Suite (@firebase/rules-unit-testing) when testing locally.
 */

export interface DirtyDozenCase {
  id: number;
  name: string;
  collection: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  expected: 'PERMISSION_DENIED';
  payload?: Record<string, unknown>;
}

export const DIRTY_DOZEN_PAYLOADS: DirtyDozenCase[] = [
  {
    id: 1,
    name: 'Spoofed Owner Creation',
    collection: 'source_videos',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: {
      userId: 'victim_uid_999',
      filename: 'test.mp4',
      originalName: 'test.mp4',
      mimeType: 'video/mp4',
      fileSize: 1024,
      duration: 60,
      status: 'uploaded',
      totalClips: 0,
      filePath: '/uploads/test.mp4',
      storageProvider: 'local',
    },
  },
  {
    id: 2,
    name: 'Shadow Field Injection',
    collection: 'source_videos',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: {
      userId: 'attacker_uid',
      filename: 'test.mp4',
      isAdmin: true,
    },
  },
  {
    id: 3,
    name: 'Unverified Email Write',
    collection: 'settings',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: {
      userId: 'unverified_uid',
      timezone: 'Asia/Kolkata',
      dailyLimit: 3,
      preferredSlots: ['10:00'],
      autoPublishPaused: false,
      defaultSubtitleStyle: 'clean',
    },
  },
  {
    id: 4,
    name: 'Cross-User PII Read',
    collection: 'users',
    operation: 'get',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'Unbounded List Scraping',
    collection: 'source_videos',
    operation: 'list',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'ID Poisoning',
    collection: 'source_videos',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Client Timestamp Forgery',
    collection: 'source_videos',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: {
      createdAt: '2020-01-01T00:00:00Z',
    },
  },
  {
    id: 8,
    name: 'Immutable Field Tampering',
    collection: 'source_videos',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    payload: {
      userId: 'other_user',
    },
  },
  {
    id: 9,
    name: 'Orphan Clip Creation',
    collection: 'clips',
    operation: 'create',
    expected: 'PERMISSION_DENIED',
    payload: {
      userId: 'attacker_uid',
      sourceVideoId: 'non_existent_video_id',
    },
  },
  {
    id: 10,
    name: 'Value Poisoning on Status',
    collection: 'source_videos',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    payload: {
      status: 'arbitrary_invalid_status',
    },
  },
  {
    id: 11,
    name: 'Immutable Log Tampering',
    collection: 'publishing_logs',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    payload: {
      status: 'success',
    },
  },
  {
    id: 12,
    name: 'Array Overflow on Preferred Slots',
    collection: 'settings',
    operation: 'update',
    expected: 'PERMISSION_DENIED',
    payload: {
      preferredSlots: Array.from({ length: 20 }, (_, i) => `${i}:00`),
    },
  },
];
