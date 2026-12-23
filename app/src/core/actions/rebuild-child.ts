/**
 * The full conversation rebuild as a process of its own: `curlew index rebuild`.
 *
 * A full rebuild reads the whole mailbox in one go. In the daemon or the window that stops every
 * send, receive and redraw for 13 s on a desktop with 113 000 mails and about 30 s on a
 * OnePlus 6T (#639). A child leaves the caller free, uses another core, and gives its memory back.
 */

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { type IndexDatabase, buildProfile, SCHEMA_VERSION } from '@curlew/store';

import type { ContactDTO } from '@curlew/protocol';

import { addressBook, type FullRebuild, openIndex, rebuildWithAddressBook } from './index-sync.ts';

/**
 * The most a pipe that has room takes without waiting. On GJS a larger write stops the caller until the
 * child reads, and the child first has to start.
 */
const PIPE_BUF = 4096;

/** The child was stopped from outside (the service stops, or memory ran out): not to be repeated here. */
export class RebuildStoppedError extends Error {}

/** This build's CLI next to the running bundle; null in a test, a checkout run from source, Android. */
function rebuildCommand(): string[] | null {
  if (!import.meta.url.startsWith('file:')) return null;
  const gjs = typeof (globalThis as { imports?: unknown }).imports !== 'undefined';
  const suffix = buildProfile === 'development' ? '-dev' : '';
  const name = `curlew${suffix}.${gjs ? 'gjs' : 'node'}.mjs`;
  const bundle = join(dirname(fileURLToPath(import.meta.url)), name);
  if (!existsSync(bundle)) return null;
  const runtime = gjs ? [process.execPath, '-m'] : [process.execPath, ...process.execArgv];
  return [...runtime, bundle, 'index', 'rebuild', '--schema', String(SCHEMA_VERSION)];
}

/**
 * Run `command` with the address book on its stdin, and parse what it prints. The caller has the
 * address book open already; a new process waits up to 15 s for it. Rejects on a failure to start
 * and on any bad ending.
 */
export function runRebuildChild(
  command: readonly string[],
  contacts: readonly ContactDTO[] | null,
): Promise<FullRebuild> {
  return new Promise((resolve, reject) => {
    const [program, ...args] = command;
    const child = spawn(program!, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    const out: Uint8Array[] = [];
    // `?.`: on GJS a child that could not start has no pipes, and only then `error` follows.
    child.stdout?.on('data', (chunk: Uint8Array) => out.push(chunk));
    child.on('error', reject);
    // A child that ends before it read everything breaks the pipe; its exit code says why.
    child.stdin?.on('error', () => {});
    const input = Buffer.from(JSON.stringify(contacts));
    for (let at = 0; at < input.length; at += PIPE_BUF) child.stdin?.write(input.subarray(at, at + PIPE_BUF));
    child.stdin?.end();
    child.on('close', (code, signal) => {
      if (signal) return reject(new RebuildStoppedError(`the rebuild process was stopped (${signal})`));
      if (code !== 0) return reject(new Error(`the rebuild process ended with ${code}`));
      try {
        const text = Buffer.concat(out).toString('utf8');
        resolve(JSON.parse(text.slice(text.indexOf('{'))) as FullRebuild);
      } catch {
        reject(new Error('the rebuild process printed no result'));
      }
    });
  });
}

/**
 * `rebuildWithAddressBook` in a child process, for the index at its normal path. Where there is no
 * CLI bundle, or the child fails, the rebuild runs here instead: slow, but the list stays right.
 */
export async function rebuildInChild(
  db: IndexDatabase,
  known?: ContactDTO[] | null,
  command: readonly string[] | null = rebuildCommand(),
): Promise<FullRebuild> {
  const contacts = known === undefined ? await addressBook() : known;
  if (command !== null) {
    try {
      return await runRebuildChild(command, contacts);
    } catch (err) {
      if (err instanceof RebuildStoppedError) throw err;
      console.error(
        `curlew: rebuilding in this process, ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return rebuildWithAddressBook(db, contacts);
}

/**
 * The child's side. `schema` is the caller's: a checkout or package updated under a running daemon
 * must not migrate the index away from it, so another version refuses before it opens the file.
 */
export async function rebuildIndex(
  schema: number,
  open: () => IndexDatabase = openIndex,
  input: AsyncIterable<Uint8Array | string> = process.stdin,
): Promise<FullRebuild> {
  if (schema !== SCHEMA_VERSION)
    throw new Error(`this curlew has index version ${SCHEMA_VERSION}, the caller ${schema}`);
  const chunks: Uint8Array[] = [];
  for await (const chunk of input) chunks.push(Buffer.from(chunk));
  const contacts = JSON.parse(Buffer.concat(chunks).toString('utf8')) as ContactDTO[] | null;
  const db = open();
  try {
    return await rebuildWithAddressBook(db, contacts);
  } finally {
    db.close();
  }
}
