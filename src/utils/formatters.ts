import type { Timestamp } from 'firebase/firestore';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / Math.pow(1024, exponent);
  return `${value >= 100 || exponent === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[exponent]}`;
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '00:00';
  const total = Math.round(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}

export function formatTimestamp(ts?: Timestamp | string | number | null, timeZone = 'Asia/Kolkata'): string {
  if (ts === null || ts === undefined || ts === '') return 'Pending';
  const date =
    typeof ts === 'number'
      ? new Date(ts)
      : typeof ts === 'string'
        ? new Date(ts)
        : ts.toDate
          ? ts.toDate()
          : null;
  if (!date || Number.isNaN(date.getTime())) return 'Pending';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone,
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

export function getStatusTone(status: string): { label: string; textClass: string } {
  switch (status) {
    case 'ready':
    case 'completed':
    case 'published':
    case 'connected':
    case 'success':
      return { label: capitalize(status), textClass: 'text-emerald-400' };
    case 'inspecting':
    case 'processing':
    case 'running':
    case 'queued':
    case 'uploading':
    case 'scheduled':
    case 'uploaded':
      return { label: capitalize(status), textClass: 'text-blue-400' };
    case 'paused':
    case 'warning':
    case 'token_expired':
      return { label: capitalize(status.replace('_', ' ')), textClass: 'text-amber-400' };
    case 'failed':
    case 'error':
    case 'cancelled':
      return { label: capitalize(status), textClass: 'text-red-400' };
    default:
      return { label: capitalize(status), textClass: 'text-slate-400' };
  }
}

function capitalize(str: string): string {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}

export function formatDisplayError(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        error?: { message?: string; code?: number };
        message?: string;
      };
      const msg = parsed.error?.message || parsed.message;
      if (msg) {
        return parsed.error?.code ? `${msg} (${parsed.error.code})` : msg;
      }
    } catch {
      const m = /"message"\s*:\s*"([^"]+)/.exec(trimmed);
      if (m?.[1]) return m[1];
    }
  }
  return trimmed;
}

