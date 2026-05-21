import { existsSync, mkdirSync } from 'fs';
import { appendFile } from 'fs/promises';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { type BufferedWriter, createBufferedWriter } from './bufferedWriter.js';
import { registerCleanup } from './cleanupRegistry.js';

type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

const LEVEL_ORDER: Record<LogLevel, number> = {
  DEBUG: 0,
  INFO: 1,
  WARN: 2,
  ERROR: 3,
};

const currentMinLevel: LogLevel =
  (process.env.CLAUDE_APP_LOG_LEVEL?.toUpperCase() as LogLevel | undefined) ??
  'INFO';

function getProjectRoot(): string {
  // Walk up from the current module to find the directory containing cli.js
  // (the project root). Works in both source (out/src/utils/) and bundled modes.
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    if (existsSync(join(dir, 'cli.js'))) {
      return dir;
    }
    const parent = resolve(dir, '..');
    if (parent === dir) break;
    dir = parent;
  }
  // Fallback: out/src/utils/appLogger.ts -> ../../../
  return resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
}

let ensuredDir: string | null = null;
const logFileNamePrefix = 'claude';

function getLogPath(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const dir = join(getProjectRoot(), 'logs');
  if (ensuredDir !== dir) {
    mkdirSync(dir, { recursive: true });
    ensuredDir = dir;
  }
  return join(dir, `${logFileNamePrefix}-${dateStr}.log`);
}

async function appendAsync(content: string): Promise<void> {
  const path = getLogPath();
  await appendFile(path, content);
}

let pendingWrite: Promise<void> = Promise.resolve();

function noop(): void {}

let writer: BufferedWriter | null = null;

function getWriter(): BufferedWriter {
  if (!writer) {
    writer = createBufferedWriter({
      writeFn: (content: string) => {
        pendingWrite = pendingWrite
          .then(() => appendAsync(content))
          .catch(noop);
      },
      flushIntervalMs: 1000,
      maxBufferSize: 100,
    });
    registerCleanup(async () => {
      writer?.flush();
      await pendingWrite;
    });
  }
  return writer;
}

export function appLog(
  level: LogLevel,
  message: string,
  data?: Record<string, unknown>,
): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[currentMinLevel]) {
    return;
  }

  const timestamp = new Date().toISOString();
  let entry = `[${timestamp}] [${level}] ${message}`;
  if (data && Object.keys(data).length > 0) {
    entry += ` ${JSON.stringify(data)}`;
  }
  entry += '\n';

  getWriter().write(entry);
}

export function appLogDebug(message: string, data?: Record<string, unknown>): void {
  appLog('DEBUG', message, data);
}

export function appLogInfo(message: string, data?: Record<string, unknown>): void {
  appLog('INFO', message, data);
}

export function appLogWarn(message: string, data?: Record<string, unknown>): void {
  appLog('WARN', message, data);
}

export function appLogError(message: string, data?: Record<string, unknown>): void {
  appLog('ERROR', message, data);
}
