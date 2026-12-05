import type { Timestamp } from 'firebase/firestore';

// Synchronized verbatim with firebase-blueprint.json & firestore.rules
export const BLUEPRINT_CONSTRAINTS = {
  ID_PATTERN: /^[a-zA-Z0-9_-]+$/,
  ID_MAX_LENGTH: 128,
  FILENAME_MAX_LENGTH: 255,
  FILEPATH_MAX_LENGTH: 512,
  ERROR_MESSAGE_MAX_LENGTH: 1000,
  TIMEZONE_MAX_LENGTH: 64,
  DAILY_LIMIT_MIN: 1,
  DAILY_LIMIT_MAX: 250,
  PREFERRED_SLOTS_MAX: 12,
  SUBTITLE_STYLES: ['clean', 'creator', 'minimal'] as const,
} as const;

export type SubtitleStyle = (typeof BLUEPRINT_CONSTRAINTS.SUBTITLE_STYLES)[number];
export type SourceVideoStatus = 'uploaded' | 'inspecting' | 'ready' | 'processing' | 'completed' | 'failed';
export type JobStage =
  | 'upload_inspection'
  | 'audio_extraction'
  | 'transcription'
  | 'highlight_detection'
  | 'clip_rendering'
  | 'youtube_upload';
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type ClipStatus = 'pending' | 'processing' | 'completed' | 'failed';
export type PublishingStatus = 'pending' | 'scheduled' | 'uploading' | 'published' | 'failed';
export type ScheduleStatus = 'scheduled' | 'publishing' | 'published' | 'paused' | 'cancelled' | 'failed';

export interface UserProfile {
  id: string;
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface SourceVideo {
  id: string;
  userId: string;
  filename: string;
  originalName: string;
  mimeType: string;
  fileSize: number;
  duration: number;
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  status: SourceVideoStatus;
  totalClips: number;
  filePath: string;
  thumbnailPath?: string;
  storageProvider: 'local' | 's3';
  errorMessage?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface ProcessingJob {
  id: string;
  userId: string;
  sourceVideoId: string;
  clipId?: string;
  stage: JobStage;
  status: JobStatus;
  progress: number;
  idempotencyKey: string;
  errorMessage?: string;
  retryCount: number;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface ClipRecord {
  id: string;
  userId: string;
  sourceVideoId: string;
  startTime: number;
  endTime: number;
  duration: number;
  title: string;
  description?: string;
  highlightScore: number;
  reason?: string;
  status: ClipStatus;
  publishingStatus: PublishingStatus;
  filePath?: string;
  thumbnailPath?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface ScheduleRecord {
  id: string;
  userId: string;
  clipId: string;
  youtubeAccountId?: string;
  scheduledFor: string;
  timezone: string;
  status: ScheduleStatus;
  youtubeVideoId?: string;
  errorMessage?: string;
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface YouTubeAccountRecord {
  id: string;
  userId: string;
  channelId: string;
  channelTitle: string;
  channelHandle?: string;
  thumbnailUrl?: string;
  status: 'connected' | 'disconnected' | 'token_expired';
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface PublishingLogRecord {
  id: string;
  userId: string;
  clipId?: string;
  scheduleId?: string;
  action: string;
  status: 'info' | 'success' | 'warning' | 'error';
  message: string;
  youtubeVideoId?: string;
  createdAt?: Timestamp;
}

export interface MusicTrackRecord {
  id: string;
  userId: string;
  title: string;
  artist: string;
  mood: string;
  bpm: number;
  duration: number;
  licenseType: string;
  filePath: string;
  createdAt?: Timestamp;
}

export type VerticalFramingMode = 'crop_center' | 'blur_backdrop';
export type YouTubePrivacyStatus = 'private' | 'unlisted' | 'public';

export interface ClipAssetRecord {
  id: string;
  userId: string;
  clipId: string;
  assetType: 'vertical_video' | 'subtitles' | 'mixed_audio' | 'thumbnail';
  filePath: string;
  subtitleStyle?: SubtitleStyle;
  musicTrackId?: string;
  createdAt?: Timestamp;
}

export interface ClipMetadataRecord {
  id: string;
  userId: string;
  clipId: string;
  title: string;
  description: string;
  hashtags: string[];
  keywords: string[];
  createdAt?: Timestamp;
  updatedAt?: Timestamp;
}

export interface UserSettings {
  id: string;
  userId: string;
  timezone: string;
  dailyLimit: number;
  preferredSlots: string[];
  autoPublishPaused: boolean;
  defaultSubtitleStyle: SubtitleStyle;
  updatedAt?: Timestamp;
}

export interface ActiveUploadItem {
  videoId: string;
  filename: string;
  fileSize: number;
  mimeType: string;
  phase: 'uploading' | 'inspecting' | 'ready' | 'failed' | 'cancelled';
  progress: number;
  uploadedBytes: number;
  errorMessage?: string;
}

export const AUTO_PIPELINE_STAGES = [
  'UPLOADED',
  'QUEUED',
  'ANALYZING VIDEO',
  'TRANSCRIBING',
  'FINDING HIGHLIGHTS',
  'GENERATING CLIPS',
  'ADDING SUBTITLES',
  'EDITING AND RENDERING',
  'GENERATING METADATA',
  'UPLOADING TO YOUTUBE',
  'PUBLISHED',
] as const;

export type AutoPipelineStage = (typeof AUTO_PIPELINE_STAGES)[number];
export type PublishFrequencyMode = 'immediate' | 'spaced' | 'daily_slots';
export type SplitMode = 'sequential' | 'ai_highlights';

export interface AutomationSettings {
  autoProcessOnUpload: boolean;
  autoPublishEnabled: boolean;
  splitMode: SplitMode;
  sequentialClipSeconds: number;
  splitUntilEnd: boolean;
  unlimitedDailyPublish: boolean;
  autoSubtitlesEnabled: boolean;
  maxClipsPerVideo: number;
  minQualityScore: number;
  minClipDuration: number;
  maxClipDuration: number;
  publishFrequency: PublishFrequencyMode;
  dailyLimit: number;
  uploadSpacingMinutes: number;
  defaultVisibility: YouTubePrivacyStatus;
  autoMetadataEnabled: boolean;
  backgroundMusicEnabled: boolean;
  defaultMusicTrackId: string;
  defaultSubtitleStyle: SubtitleStyle;
  timezone: string;
  preferredSlots: string[];
  updatedAt?: string;
}

export interface AutoPipelineClipItem {
  clipId: string;
  index: number;
  stage: AutoPipelineStage;
  status: 'queued' | 'processing' | 'waiting_schedule' | 'published' | 'rendered_only' | 'failed';
  progress: number;
  startTime: number;
  endTime: number;
  duration: number;
  highlightScore: number;
  reason: string;
  title: string;
  description: string;
  hashtags: string[];
  keywords: string[];
  transcriptSnippet?: string;
  filePath?: string;
  thumbnailPath?: string;
  mediaToken?: string;
  youtubeVideoId?: string;
  watchUrl?: string;
  scheduleId?: string;
  scheduledFor?: string;
  retryCount: number;
  errorMessage?: string;
  updatedAt: number;
}

export interface AutoPipelineLogEntry {
  at: number;
  stage: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
  clipId?: string;
}

export interface AutoPipelineJob {
  jobId: string;
  uid: string;
  sourceVideoId: string;
  sourceVideoName: string;
  splitMode?: SplitMode;
  stage: AutoPipelineStage;
  status: 'queued' | 'running' | 'completed' | 'partial' | 'failed';
  progress: number;
  durationSeconds: number;
  width?: number;
  height?: number;
  fps?: number;
  codec?: string;
  thumbnailPath?: string;
  videoMediaToken?: string;
  detectedHighlightsCount: number;
  clipsGeneratedCount: number;
  clipsPublishedCount: number;
  hasExistingCaptions?: boolean;
  captionCheckReason?: string;
  retryCount: number;
  errorMessage?: string;
  clips: AutoPipelineClipItem[];
  logs: AutoPipelineLogEntry[];
  createdAt: number;
  updatedAt: number;
}

