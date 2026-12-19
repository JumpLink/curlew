/**
 * Which sent text a delivery report is about.
 *
 * A status report names the recipient and the message reference (TP-MR) the network gave the
 * text when it left, nothing else. TP-MR is one byte, so it repeats after 256 sends: the table
 * keeps the newest 256, and a report is matched by number AND reference. It lives in a file, not
 * in memory, because the report may come hours later, after a daemon restart, and the text may
 * have been sent by another process than the one receiving the report.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeAddress, samePhone } from '@curlew/protocol';

/** One sent text a report may still come for. */
export interface SentReference {
  /** The number it went to, canonical. */
  number: string;
  /** TP-MR, 0–255. */
  reference: number;
  /** `SentMessage.id`: what the store finds the message by. */
  id: string;
  chatRemoteId: string;
  /** Unix ms of the send. */
  at: number;
}

export interface SentReferences {
  remember(entry: SentReference): void;
  /** The newest send to `number` under `reference`; null when none is known. */
  find(number: string, reference: number): SentReference | null;
  /** The report was final: forget it. */
  forget(entry: SentReference): void;
}

/** TP-MR is a byte: more could never be told apart. */
export const MAX_REFERENCES = 256;
/** Longer than any SMSC keeps retrying a text (the validity period). */
export const REFERENCE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function matches(entry: SentReference, number: string, reference: number): boolean {
  if (entry.reference !== reference) return false;
  // Some modems leave the report's number empty; the reference is then all there is.
  if (number.trim() === '') return true;
  const canonical = normalizeAddress('phone', number);
  return canonical !== null && samePhone(entry.number, canonical);
}

/** The newest match: entries are kept oldest first. */
function newest(entries: SentReference[], number: string, reference: number): SentReference | null {
  for (let i = entries.length - 1; i >= 0; i--) if (matches(entries[i], number, reference)) return entries[i];
  return null;
}

/** `entry` added, replacing an older send to the same number under the same reference. */
function withEntry(entries: SentReference[], entry: SentReference): SentReference[] {
  return [...entries.filter((e) => !(e.number === entry.number && e.reference === entry.reference)), entry];
}

function pruned(entries: SentReference[], now: number): SentReference[] {
  return entries
    .filter((e) => now - e.at < REFERENCE_TTL_MS)
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_REFERENCES);
}

/** The table in memory: tests, and the fallback when the file cannot be written. */
export function memoryReferences(now: () => number = Date.now): SentReferences {
  let entries: SentReference[] = [];
  return {
    remember(entry) {
      entries = pruned(withEntry(entries, entry), now());
    },
    find(number, reference) {
      return newest(pruned(entries, now()), number, reference);
    },
    forget(entry) {
      entries = entries.filter((e) => e.id !== entry.id);
    },
  };
}

function isEntry(value: unknown): value is SentReference {
  const e = value as Partial<SentReference> | null;
  return (
    typeof e?.number === 'string' &&
    typeof e.reference === 'number' &&
    typeof e.id === 'string' &&
    typeof e.chatRemoteId === 'string' &&
    typeof e.at === 'number'
  );
}

/**
 * The table as `sms-references.json` in `dir`, read and written on each call — a handful of
 * sends a day, so simplicity wins over caching. A file that cannot be read is an empty table; one
 * that cannot be written loses delivery state, never a text.
 */
export function fileReferences(dir: string, now: () => number = Date.now): SentReferences {
  const path = join(dir, 'sms-references.json');
  const read = (): SentReference[] => {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      return Array.isArray(parsed) ? parsed.filter(isEntry) : [];
    } catch {
      return [];
    }
  };
  const write = (entries: SentReference[]): void => {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(pruned(entries, now())), { mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      // Delivery state is lost for this text; the text itself went out.
    }
  };
  return {
    remember(entry) {
      write(withEntry(read(), entry));
    },
    find(number, reference) {
      return newest(pruned(read(), now()), number, reference);
    },
    forget(entry) {
      const entries = read();
      const kept = entries.filter((e) => e.id !== entry.id);
      if (kept.length !== entries.length) write(kept);
    },
  };
}
