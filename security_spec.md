# CLIPFORGE AI — Security Specification (Phase 0 TDD)

## 1. Data Invariants

1. **Identity & Ownership**: Every user-scoped document (`source_videos`, `processing_jobs`, `clips`, `clip_assets`, `metadata`, `schedules`, `publishing_logs`, `youtube_accounts`, `music_library`, `settings`) MUST store `userId == request.auth.uid` on creation and preserve `userId` as immutable on updates.
2. **Verified Email Requirement**: All writes require `request.auth != null && request.auth.token.email_verified == true`.
3. **PII Isolation**: `/users/{userId}` stores `email` and `displayName` and is strictly readable/writable only by the matching `userId`. No blanket `isSignedIn()` reads exist anywhere.
4. **No Video Binaries in Firestore**: `source_videos` and `clip_assets` only store validated string paths (`<= 512` chars) and numeric metadata (`fileSize`, `duration`, `width`, `height`).
5. **Relational Integrity**:
   - `processing_jobs` cannot be created without an existing `source_videos/{sourceVideoId}` owned by `request.auth.uid`.
   - `clips` cannot be created without an existing `source_videos/{sourceVideoId}` owned by `request.auth.uid`.
   - `clip_assets`, `metadata`, and `schedules` cannot be created without an existing `clips/{clipId}` owned by `request.auth.uid`.
6. **Temporal Integrity**: `createdAt` must equal `request.time` on creation and remain immutable on update; `updatedAt` must equal `request.time` on creation and update.
7. **Strict Path & String Bounds**: All document IDs match `^[a-zA-Z0-9_\-]+$` (`<= 128` chars), and every string and array has an explicit `.size()` upper bound.
8. **Secure List Queries**: Every `allow list` rule evaluates `resource.data.userId == request.auth.uid` (without calling `get()` or `exists()`).

## 2. The "Dirty Dozen" Adversarial Payloads

1. **Spoofed Owner Creation** (`source_videos`): `{ userId: "victim_uid", ... }` by attacker -> `PERMISSION_DENIED`.
2. **Ghost / Shadow Field Injection** (`source_videos`): Valid fields plus `{ isAdmin: true }` -> `PERMISSION_DENIED` (`keys().hasOnly(...)`).
3. **Unverified Email Write** (`settings`): Valid payload with `email_verified: false` -> `PERMISSION_DENIED`.
4. **Cross-User PII Read** (`users/victim_uid`): Authenticated user reads another user's `/users/{userId}` -> `PERMISSION_DENIED`.
5. **Unbounded List Scraping** (`source_videos`): `list` query without `where('userId', '==', uid)` -> `PERMISSION_DENIED`.
6. **ID Poisoning** (`source_videos/bad$id`): Document ID containing invalid characters or `> 128` chars -> `PERMISSION_DENIED`.
7. **Timestamp Forgery** (`source_videos`): `createdAt` set to a client-chosen past timestamp instead of `serverTimestamp()` -> `PERMISSION_DENIED`.
8. **Immutable Field Tampering** (`source_videos`): Update changing `userId` or `createdAt` -> `PERMISSION_DENIED`.
9. **Orphan Clip Creation** (`clips`): Creating a clip referencing a non-existent or another user's `sourceVideoId` -> `PERMISSION_DENIED`.
10. **Value Poisoning** (`source_videos`): Updating `filename` with a 2KB string or `status` with `"hacked"` -> `PERMISSION_DENIED`.
11. **Terminal State Mutation** (`publishing_logs`): Attempting to update an immutable `publishing_logs` document -> `PERMISSION_DENIED`.
12. **Array Overflow** (`settings` / `metadata`): Sending `preferredSlots` with > 12 items or `hashtags` with > 15 items -> `PERMISSION_DENIED`.
