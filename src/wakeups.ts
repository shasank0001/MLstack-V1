import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface WakeupEvent {
  timestamp: string;
  event: string;
  run_id?: string;
  study_id?: string;
  job_id?: string;
  status?: string;
  tier?: 1 | 2;
  code?: string;
  reason?: string;
  flags?: string[];
}

export interface WakeupReadResult {
  events: WakeupEvent[];
  nextOffset: number;
}

/**
 * Tail `.mlstack/wakeups.jsonl` from a byte offset without re-reading earlier notifications.
 * Tolerates partial trailing writes and file truncation/rotation safely.
 */
export function readNewWakeups(stateDir: string | undefined, fromOffset: number, maxBytes = 65536): WakeupReadResult {
  if (!stateDir) return { events: [], nextOffset: fromOffset };
  const filePath = join(stateDir, 'wakeups.jsonl');
  if (!existsSync(filePath)) return { events: [], nextOffset: 0 };
  let size: number;
  try {
    size = statSync(filePath).size;
  } catch {
    return { events: [], nextOffset: fromOffset };
  }
  const offset = size < fromOffset ? 0 : fromOffset;
  if (size <= offset) return { events: [], nextOffset: offset };

  const toRead = Math.min(size - offset, maxBytes);
  const buf = Buffer.alloc(toRead);
  const fd = openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, buf, 0, toRead, offset);
  } finally {
    closeSync(fd);
  }
  if (bytesRead <= 0) return { events: [], nextOffset: offset };

  const slice = buf.subarray(0, bytesRead);
  const lastNewlineByte = slice.lastIndexOf(0x0a);
  if (lastNewlineByte === -1) {
    // If the buffer filled up with no newline at all, advance past the oversized corrupt/long chunk
    // so wakeup delivery never stalls permanently.
    if (bytesRead >= maxBytes) {
      return { events: [], nextOffset: offset + bytesRead };
    }
    // Wait for trailing newline to complete the JSONL line.
    return { events: [], nextOffset: offset };
  }
  const complete = slice.subarray(0, lastNewlineByte).toString('utf8');
  const consumedBytes = lastNewlineByte + 1;
  const events: WakeupEvent[] = [];
  for (const line of complete.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as WakeupEvent;
      if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') {
        events.push(parsed);
      }
    } catch { /* Skip malformed line. */ }
  }
  return { events, nextOffset: offset + consumedBytes };
}

export function currentWakeupOffset(stateDir: string | undefined): number {
  if (!stateDir) return 0;
  const filePath = join(stateDir, 'wakeups.jsonl');
  if (!existsSync(filePath)) return 0;
  try { return statSync(filePath).size; } catch { return 0; }
}

export function formatWakeupNotification(ev: WakeupEvent): { text: string; level: 'info' | 'warning' } {
  if (ev.event === 'watchdog.triggered') {
    const tag = ev.code ?? 'watchdog';
    const run = ev.run_id ?? 'run';
    return {
      level: 'warning',
      text: `MLStack Tier ${ev.tier ?? 1} watchdog (${tag}) stopped ${run}: ${ev.reason ?? 'threshold exceeded'}`,
    };
  }
  if (ev.event === 'run.settled') {
    const run = ev.run_id ?? 'run';
    const status = ev.status ?? 'settled';
    const flags = ev.flags?.length ? ` [${ev.flags.join(', ')}]` : '';
    return {
      level: status === 'completed' ? 'info' : 'warning',
      text: `MLStack ${run} ${status}${flags}`,
    };
  }
  return {
    level: 'info',
    text: `MLStack event ${ev.event}${ev.run_id ? ` (${ev.run_id})` : ''}`,
  };
}
