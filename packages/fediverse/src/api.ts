/**
 * The part of the Mastodon client API curlew reads, over plain `fetch`.
 *
 * Only what direct messages need, typed as loosely as servers fill it: GoToSocial, Mastodon and
 * others agree on the names, not on which fields are present. `FediverseApi` has no method that
 * writes, and its one request function sends nothing but GET.
 *
 * No error here carries a response body or a URL with parameters: a body can quote a message.
 */

import { _, ChatRateLimitedError, fmt } from '@curlew/protocol';

export interface ApiAccount {
  id: string;
  /** `name` for an account of this server, `name@server` for any other. */
  acct: string;
  display_name?: string;
  url?: string;
  avatar_static?: string;
  avatar?: string;
  bot?: boolean;
  /** The moderation of the reader's server restricted this account. */
  limited?: boolean;
}

export interface ApiMention {
  id: string;
  acct: string;
  url?: string;
}

export interface ApiMedia {
  id: string;
  type: string;
  url: string | null;
  preview_url?: string | null;
  remote_url?: string | null;
  description?: string | null;
  blurhash?: string | null;
  meta?: {
    original?: { width?: number; height?: number; duration?: number };
    length?: string;
  } | null;
}

export interface ApiStatus {
  id: string;
  created_at: string;
  edited_at?: string | null;
  in_reply_to_id?: string | null;
  visibility: string;
  spoiler_text?: string;
  content: string;
  account: ApiAccount;
  mentions: ApiMention[];
  media_attachments?: ApiMedia[];
  favourited?: boolean;
  favourites_count?: number;
  poll?: { options?: Array<{ title?: string }> } | null;
}

export interface ApiConversation {
  id: string;
  unread: boolean;
  accounts: ApiAccount[];
  last_status: ApiStatus | null;
}

export interface ApiNotification {
  id: string;
  type: string;
  account?: ApiAccount;
  status?: ApiStatus | null;
  /** Mastodon kept it out of the list, because of the reader's filter settings. */
  filtered?: boolean;
}

/** Mastodon's list of people whose notifications it holds back. */
interface ApiNotificationRequest {
  id: string;
  updated_at?: string;
  notifications_count?: string;
  account: ApiAccount;
}

export interface ApiContext {
  ancestors: ApiStatus[];
  descendants: ApiStatus[];
}

/** What a session reads. The account is the one the token belongs to. */
export interface FediverseApi {
  /** The conversations of the account, newest first: all of them, or only the first `pages` pages. */
  conversations(pages?: number): Promise<ApiConversation[]>;
  /**
   * Direct messages the server holds back, newest first. Mastodon does so by default with people the
   * account does not follow and has not written to: such a message is in no conversation and not announced.
   */
  held(): Promise<ApiStatus[]>;
  /** The chain around a status, or null when the server no longer has the status. */
  context(statusId: string): Promise<ApiContext | null>;
  /** One status, or null when the server says it is gone or not for this account. */
  status(statusId: string): Promise<ApiStatus | null>;
  /** One account by its handle, or null when the server does not know it. */
  account(handle: string): Promise<ApiAccount | null>;
  /** Who favourited a status. */
  favouritedBy(statusId: string): Promise<ApiAccount[]>;
  /**
   * The notifications right after `after`, newest first, or the newest one alone without it.
   * They are listed in the order they ARRIVED, which the statuses themselves are not.
   */
  notifications(after: string | null): Promise<ApiNotification[]>;
  /** The address the server names for live updates, or null. */
  streaming(): Promise<string | null>;
}

/** The login is over: revoked, or the account was closed. `loggedOut` is what the daemon looks at. */
export class FediverseLoggedOutError extends Error {
  readonly name = 'FediverseLoggedOutError';
  readonly loggedOut = true;
}

/** A request the server refused, by status only. */
export class FediverseHttpError extends Error {
  readonly name = 'FediverseHttpError';
  readonly status: number;

  constructor(status: number, host: string) {
    super(fmt(_('{server} answered with an error (HTTP {status})'), { server: host, status: String(status) }));
    this.status = status;
  }
}

/** How long one request may take. A phone that lost its network must not wait for the system's limit. */
export const REQUEST_TIMEOUT_MS = 30_000;

/** Conversations per page; the servers allow at most 40. */
const PAGE = 40;

/** Without a hint from the server: long enough to matter, short enough to be forgiven. */
const DEFAULT_WAIT_MS = 60_000;

/** `https:` always; `http:` only to this very computer, for a test server. */
export function isAllowedServer(url: URL): boolean {
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
}

/** When a 429 may be asked again, from `Retry-After` (seconds) or Mastodon's reset time. */
export function retryAfterMs(headers: Headers, now = Date.now()): number {
  const seconds = Number(headers.get('retry-after') ?? Number.NaN);
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000;
  const raw = headers.get('x-ratelimit-reset');
  // Mastodon writes a date, GoToSocial seconds since 1970.
  const reset = raw === null ? Number.NaN : /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw);
  return Number.isFinite(reset) && reset > now ? reset - now : DEFAULT_WAIT_MS;
}

/** The address of the next (older) page, from a `Link` header; only on the same server. */
export function nextPage(link: string | null, server: string): string | null {
  const match = link?.split(/,\s*(?=<)/).find((part) => /;\s*rel="?next"?/i.test(part));
  const url = match ? /<([^>]+)>/.exec(match)?.[1] : undefined;
  if (url === undefined) return null;
  const next = new URL(url, server);
  // Only path and query are taken: the token never follows a link to another host, and a server
  // behind a proxy that writes `http:` here still works.
  return next.host === new URL(server).host ? `${next.pathname}${next.search}` : null;
}

interface CallOptions {
  method: string;
  headers?: Record<string, string>;
  body?: BodyInit;
  /** Statuses that answer null instead of throwing. */
  none?: readonly number[];
  timeoutMs?: number;
}

export interface ApiConnection {
  /** The server's address, without a trailing slash. */
  server: string;
  accessToken: string;
  fetch: typeof globalThis.fetch;
}

/** One request. Throws for everything but a success, except the statuses listed in `none`. */
export async function call(
  { server, accessToken, fetch }: ApiConnection,
  path: string,
  { none = [], timeoutMs = REQUEST_TIMEOUT_MS, headers, ...init }: CallOptions,
): Promise<Response | null> {
  const response = await fetch(`${server}${path}`, {
    ...init,
    headers: { ...headers, Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    // A redirect would carry the token along.
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.ok) return response;
  // The body is not read, only its connection is given back.
  await response.body?.cancel().catch(() => {});
  if (none.includes(response.status)) return null;
  if (response.status === 429) throw new ChatRateLimitedError(retryAfterMs(response.headers));
  if (response.status === 401) {
    throw new FediverseLoggedOutError(_('the server no longer accepts this login — add the account again in Accounts'));
  }
  throw new FediverseHttpError(response.status, new URL(server).host);
}

/** All this file can do: read. What changes something on the server is in `write-api.ts`. */
const get = (connection: ApiConnection, path: string, none?: readonly number[]): Promise<Response | null> =>
  call(connection, path, { method: 'GET', none });

const list = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

/** 404: gone, or never for this account. 410: GoToSocial's word for deleted. */
const GONE = [404, 410];

export function createFediverseApi(connection: ApiConnection): FediverseApi {
  const json = async (path: string, none?: readonly number[]): Promise<unknown> =>
    (await get(connection, path, none))?.json() ?? null;
  const id = encodeURIComponent;
  /** What each person's held messages were when their request last changed. */
  let heldBy = new Map<string, { version: string; statuses: ApiStatus[] }>();
  const heldFrom = async (person: string): Promise<ApiStatus[]> => {
    const query = `include_filtered=true&types[]=mention&limit=${PAGE}&account_id=${id(person)}`;
    const mentions = list<ApiNotification>(await json(`/api/v1/notifications?${query}`));
    return mentions.flatMap(({ filtered, status }) => (filtered && status?.visibility === 'direct' ? [status] : []));
  };
  return {
    async conversations(pages = Number.POSITIVE_INFINITY) {
      const all: ApiConversation[] = [];
      const seen = new Set<string>();
      let path: string | null = `/api/v1/conversations?limit=${PAGE}`;
      // A server that names a page twice would be asked for ever.
      while (path !== null && !seen.has(path) && seen.size < pages) {
        seen.add(path);
        const response: Response | null = await get(connection, path);
        const page = list<ApiConversation>(await response?.json());
        if (page.length === 0) break;
        all.push(...page);
        path = nextPage(response?.headers.get('link') ?? null, connection.server);
      }
      return all;
    },
    async held() {
      // Only Mastodon has this list. One page of people will do: they are strangers, the newest come first.
      const requests = list<ApiNotificationRequest>(
        await json(`/api/v1/notifications/requests?limit=${PAGE}`, GONE),
      );
      const now: typeof heldBy = new Map();
      for (const { id: request, updated_at, notifications_count, account } of requests) {
        if (account.limited) continue;
        const version = `${updated_at} ${notifications_count}`;
        const known = heldBy.get(request);
        now.set(
          request,
          known?.version === version ? known : { version, statuses: await heldFrom(account.id) },
        );
      }
      heldBy = now;
      return [...now.values()].flatMap(({ statuses }) => statuses);
    },
    async context(statusId) {
      const body = (await json(`/api/v1/statuses/${id(statusId)}/context`, GONE)) as Partial<ApiContext> | null;
      return body === null ? null : { ancestors: list(body.ancestors), descendants: list(body.descendants) };
    },
    async status(statusId) {
      return (await json(`/api/v1/statuses/${id(statusId)}`, GONE)) as ApiStatus | null;
    },
    async account(handle) {
      return (await json(`/api/v1/accounts/lookup?acct=${id(handle.slice(1))}`, GONE)) as ApiAccount | null;
    },
    async favouritedBy(statusId) {
      return list(await json(`/api/v1/statuses/${id(statusId)}/favourited_by`, GONE));
    },
    async notifications(after) {
      const types = ['mention', 'update', 'favourite'].map((type) => `&types[]=${type}`).join('');
      const range = after === null ? 'limit=1' : `limit=${PAGE}&min_id=${id(after)}`;
      return list(await json(`/api/v1/notifications?${range}${types}`));
    },
    async streaming() {
      const instance = (await json('/api/v2/instance', [404])) as {
        configuration?: { urls?: { streaming?: unknown } };
      } | null;
      const named = instance?.configuration?.urls?.streaming;
      return typeof named === 'string' ? named : null;
    },
  };
}
