/**
 * The WhatsApp Web version the socket announces on connect.
 *
 * Baileys ships a version number frozen at its release. WhatsApp turns away a version that has
 * grown too old, with `405 Connection Failure` before any credentials are checked: a build with
 * Baileys 7.0.0-rc14 (July 2026) did that from the end of November and the daemon reconnected
 * every five minutes for two weeks. So the version is read from the source a browser uses, at
 * most once per `REFRESH_MS`, and Baileys' own number stays the fallback for an offline start.
 *
 * Neither request carries an account, a key or anything from the index.
 */

import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from 'baileys';

export type WaVersion = [number, number, number];

/** How long a fetched version stays in use before the next connect asks again. */
export const REFRESH_MS = 6 * 60 * 60_000;
/** A start must not wait on a slow network: past this the fallback is used. */
export const FETCH_TIMEOUT_MS = 8_000;

export interface VersionSources {
  /** WhatsApp Web's own service worker — what a browser runs. */
  web: () => Promise<{ version: WaVersion; isLatest: boolean }>;
  /** The number the Baileys project keeps current on its master branch. */
  baileys: () => Promise<{ version: WaVersion; isLatest: boolean }>;
}

const defaultSources: VersionSources = {
  web: () => fetchLatestWaWebVersion() as Promise<{ version: WaVersion; isLatest: boolean }>,
  baileys: () => fetchLatestBaileysVersion() as Promise<{ version: WaVersion; isLatest: boolean }>,
};

let sources: VersionSources = defaultSources;
let current: WaVersion | undefined;
let fetchedAt = 0;
let pending: Promise<WaVersion | undefined> | null = null;
let clock: () => number = Date.now;

function withTimeout<T>(work: Promise<T>): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), FETCH_TIMEOUT_MS);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

async function lookup(): Promise<WaVersion | undefined> {
  for (const source of [sources.web, sources.baileys]) {
    const found = await withTimeout(source());
    // `isLatest: false` is Baileys' answer when the fetch failed: its bundled number, no news.
    if (found?.isLatest) return found.version;
  }
  return undefined;
}

/**
 * The version to announce, resolved now. Returns the version in use when it is fresh, otherwise
 * asks WhatsApp; never rejects — undefined means "let Baileys use its own number".
 */
export function resolveWaVersion(): Promise<WaVersion | undefined> {
  if (current && clock() - fetchedAt < REFRESH_MS) return Promise.resolve(current);
  pending ??= lookup()
    .then((version) => {
      if (version) {
        current = version;
        fetchedAt = clock();
      }
      return current;
    })
    .finally(() => {
      pending = null;
    });
  return pending;
}

/**
 * The version known so far, without waiting. A stale value starts a refresh in the background so
 * the next reconnect of a long-running daemon carries a current one.
 */
export function knownWaVersion(): WaVersion | undefined {
  if (!current || clock() - fetchedAt >= REFRESH_MS) void resolveWaVersion();
  return current;
}

/** Tests only: swap the sources and forget what was fetched. */
export function resetWaVersionForTests(next?: { sources?: VersionSources; now?: () => number }): void {
  sources = next?.sources ?? defaultSources;
  clock = next?.now ?? Date.now;
  current = undefined;
  fetchedAt = 0;
  pending = null;
}
