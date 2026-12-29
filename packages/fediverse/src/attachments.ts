/**
 * Fetching media and profile pictures.
 *
 * Media of a direct message is an ordinary web address that opens without a login (ADR 0029), so the
 * access token is never sent along. Only `https:` and public hosts are asked, except the account's own
 * server; a redirect is followed by hand so every hop passes the same check.
 */

import {
  _,
  type AccountRef,
  type AttachmentFetcher,
  type AvatarSource,
  type ByteSink,
  type FetchableAttachment,
  fmt,
  isPublicHost,
} from '@curlew/protocol';
import type { FediverseApi } from './api.ts';
import { handlesOf } from './handle.ts';

type Fetch = typeof globalThis.fetch;

interface Fetched {
  mimeType: string | null;
  size: number;
}

const MAX_REDIRECTS = 3;

/** The address in a stored handle, or null when there is none. */
function urlOf(handle: string): string | null {
  try {
    const url = (JSON.parse(handle) as { url?: unknown } | null)?.url;
    return typeof url === 'string' ? url : null;
  } catch {
    return null;
  }
}

async function open(fetch: Fetch, server: string, start: string, signal?: AbortSignal): Promise<Response> {
  let url = new URL(start);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const own = url.origin === new URL(server).origin;
    if (!own && (url.protocol !== 'https:' || !isPublicHost(url.hostname))) {
      throw new Error(_('the file is not on a public https server'));
    }
    const response = await fetch(url.href, { method: 'GET', redirect: 'manual', signal });
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => {});
      url = new URL(location, url);
      continue;
    }
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    throw new Error(fmt(_('the file server refused the download ({reason})'), { reason: `HTTP ${response.status}` }));
  }
  throw new Error(fmt(_('the file server refused the download ({reason})'), { reason: _('too many redirects') }));
}

async function download(
  fetch: Fetch,
  server: string,
  url: string,
  sink: ByteSink,
  { maxBytes, signal }: { maxBytes: number; signal?: AbortSignal },
): Promise<Fetched> {
  const response = await open(fetch, server, url, signal);
  const tooLarge = (): Error =>
    new Error(fmt(_('the attachment is larger than the limit of {limit} bytes'), { limit: String(maxBytes) }));
  const reader = response.body?.getReader();
  let size = 0;
  try {
    if (Number(response.headers.get('content-length') ?? 0) > maxBytes) throw tooLarge();
    for (;;) {
      const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
      if (done || !value) break;
      signal?.throwIfAborted();
      size += value.byteLength;
      if (size > maxBytes) throw tooLarge();
      await sink.write(value);
    }
  } catch (err) {
    // A refused or aborted download must not leave the connection open behind it.
    await reader?.cancel().catch(() => {});
    throw err;
  }
  return { mimeType: response.headers.get('content-type')?.split(';')[0]?.trim() || null, size };
}

export class FediverseAttachments implements AttachmentFetcher {
  private readonly fetchFn: Fetch;
  private readonly server: string;

  constructor(fetchFn: Fetch, server: string) {
    this.fetchFn = fetchFn;
    this.server = server;
  }

  async fetchAttachment(
    _account: AccountRef,
    attachment: FetchableAttachment,
    sink: ByteSink,
    options: { maxBytes: number; signal?: AbortSignal },
  ): Promise<Fetched> {
    const url = urlOf(attachment.handle);
    if (url === null) throw new Error(_('this Fediverse attachment cannot be found any more'));
    return download(this.fetchFn, this.server, url, sink, options);
  }
}

export class FediverseAvatars implements AvatarSource {
  private readonly api: FediverseApi;
  private readonly fetchFn: Fetch;
  private readonly server: string;

  constructor(api: FediverseApi, fetchFn: Fetch, server: string) {
    this.api = api;
    this.fetchFn = fetchFn;
    this.server = server;
  }

  /** `peer` is the chat's address: one person has a picture, a group has none. */
  async fetchAvatar(
    peer: string,
    sink: ByteSink,
    options: { maxBytes: number; signal?: AbortSignal },
  ): Promise<Fetched | null> {
    const handles = handlesOf(peer);
    if (handles?.length !== 1) return null;
    const account = await this.api.account(handles[0]);
    // The still picture: an animated one would play in the chat list.
    const url = account?.avatar_static || account?.avatar;
    // Both servers show a stand-in for somebody without a picture; curlew's initials say more.
    if (!url || /\/(missing\.png|default_avatars\/.*)$/.test(new URL(url).pathname)) return null;
    return download(this.fetchFn, this.server, url, sink, options);
  }

  async close(): Promise<void> {}
}
