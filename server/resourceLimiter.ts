export class AsyncSemaphore {
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly waitQueue: Array<() => void> = [];

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, Math.round(maxConcurrent));
  }

  get activeCount(): number {
    return this.active;
  }

  get pendingCount(): number {
    return this.waitQueue.length;
  }

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.waitQueue.shift();
      if (next) {
        next();
      }
    }
  }
}

export function getFfmpegThreads(): number {
  const parsed = Number(process.env.FFMPEG_THREADS || '2');
  return Number.isFinite(parsed) ? Math.min(8, Math.max(1, Math.round(parsed))) : 2;
}

export function shouldAutoCleanupSourceAfterPublish(): boolean {
  return String(process.env.AUTO_CLEANUP_SOURCE_AFTER_PUBLISH || 'false').toLowerCase() === 'true';
}

export const ffmpegSemaphore = new AsyncSemaphore(
  Math.min(4, Math.max(1, Number(process.env.FFMPEG_CONCURRENCY || '1') || 1))
);

export const pipelineSemaphore = new AsyncSemaphore(
  Math.min(3, Math.max(1, Number(process.env.PIPELINE_CONCURRENCY || '1') || 1))
);
