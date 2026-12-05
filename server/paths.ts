import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export function getPersistentBaseDir(): string {
  const renderDisk = process.env.RENDER_DISK_PATH?.trim();
  if (renderDisk) {
    return path.resolve(renderDisk);
  }
  const explicitDataDir = process.env.DATA_DIR?.trim();
  if (explicitDataDir) {
    return path.resolve(explicitDataDir);
  }
  return process.cwd();
}

export function resolveStorageSubdir(envValue: string | undefined, defaultRelPath: string): string {
  const base = getPersistentBaseDir();
  const raw = envValue?.trim() || defaultRelPath;
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(base, raw);
}

export function getAppDataRoot(): string {
  const renderDisk = process.env.RENDER_DISK_PATH?.trim();
  if (renderDisk) {
    return path.resolve(renderDisk, 'data');
  }
  const explicitDataDir = process.env.DATA_DIR?.trim();
  if (explicitDataDir) {
    return path.resolve(explicitDataDir);
  }
  return path.resolve(process.cwd(), 'data');
}

export const DATA_PATHS = {
  get root() {
    return getAppDataRoot();
  },
  get pipelineDir() {
    return path.join(getAppDataRoot(), 'pipeline');
  },
  get scheduleDir() {
    return path.join(getAppDataRoot(), 'schedules');
  },
  get settingsDir() {
    return path.join(getAppDataRoot(), 'automation_settings');
  },
  get historyDir() {
    return path.join(getAppDataRoot(), 'publish_history');
  },
  get tokenStoreDir() {
    const explicit = process.env.TOKEN_STORE_DIR?.trim();
    if (explicit) {
      return path.isAbsolute(explicit)
        ? path.resolve(explicit)
        : path.resolve(getPersistentBaseDir(), explicit);
    }
    return path.join(getAppDataRoot(), 'youtube_tokens');
  },
  get cacheDir() {
    return path.join(getAppDataRoot(), 'cache');
  },
};

export async function ensureAppDataDirs(): Promise<void> {
  await Promise.all([
    fsp.mkdir(DATA_PATHS.pipelineDir, { recursive: true }),
    fsp.mkdir(DATA_PATHS.scheduleDir, { recursive: true }),
    fsp.mkdir(DATA_PATHS.settingsDir, { recursive: true }),
    fsp.mkdir(DATA_PATHS.historyDir, { recursive: true }),
    fsp.mkdir(DATA_PATHS.tokenStoreDir, { recursive: true }),
    fsp.mkdir(DATA_PATHS.cacheDir, { recursive: true }),
  ]);
}

export function fileExistsSync(filePath: string): boolean {
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
}
