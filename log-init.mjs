// Log-init: standalone ESM logger that writes to logs/ folder
// Imported by cli.js at startup for always-on file-based logging
import { mkdirSync, appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const __dirname = dirname(fileURLToPath(import.meta.url));
const logsDir = join(__dirname, 'logs');

// Ensure logs directory exists
try { mkdirSync(logsDir, { recursive: true }); } catch {}

const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
const logPath = join(logsDir, `claude-${dateStr}.log`);

function formatLog(level, message, data) {
  const ts = new Date().toISOString();
  let entry = `[${ts}] [${level}] ${message}`;
  if (data && Object.keys(data).length > 0) {
    try { entry += ' ' + JSON.stringify(data); } catch {}
  }
  return entry + '\n';
}

function writeLog(level, message, data) {
  try {
    appendFileSync(logPath, formatLog(level, message, data));
  } catch {}
}

// Write startup entry
const args = process.argv.slice(2).filter(a => !a.startsWith('--debug'));
writeLog('INFO', 'CLI started', { args: args.join(' ') || '(none)', pid: process.pid, cwd: process.cwd() });

// Capture uncaught exceptions
process.on('uncaughtException', (err) => {
  writeLog('ERROR', `Uncaught: ${err.message}`, { stack: err.stack });
});

// Capture unhandled rejections
process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  const stack = reason instanceof Error ? reason.stack : undefined;
  writeLog('ERROR', `Unhandled rejection: ${msg}`, { stack });
});

// Capture warnings
process.on('warning', (warn) => {
  writeLog('WARN', warn.message, { stack: warn.stack });
});

// Capture process exit (must use sync I/O - appendFileSync is fine)
process.on('exit', (code) => {
  const level = code === 0 ? 'INFO' : 'ERROR';
  try {
    appendFileSync(logPath, formatLog(level, `CLI exited`, { code }));
  } catch {}
});

// Capture termination signals
['SIGINT', 'SIGTERM', 'SIGHUP'].forEach((signal) => {
  process.on(signal, () => {
    writeLog('WARN', `Received ${signal}, shutting down`);
    const exitBase = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 }[signal] ?? 15;
    process.exit(128 + exitBase);
  });
});

// Also hook into the existing logError function by patching the module system
// Export write functions for direct use from other modules if needed
export { writeLog, logPath };
