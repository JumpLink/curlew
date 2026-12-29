/**
 * A Mastodon-API server in memory, behind `fetch`, with what was measured on GoToSocial (ADR 0029): one
 * conversation per chain and set of people, notifications in the order of arrival, 404 for a status
 * that does not name the reader. All people are made up.
 */

import type { ApiAccount, ApiStatus } from '@curlew/fediverse';

export const SERVER = 'https://social.example.org';
export const ME = '@anna@example.org';
export const BEN = '@ben@example.org';
export const CORA = '@cora@other.example';
export const TOKEN = 'token-anna';

const T0 = Date.parse('2026-11-01T10:00:00Z');
export const at = (seconds: number): number => T0 + seconds * 1000;

const account = (handle: string): ApiAccount => {
  const [, name, domain] = handle.split('@');
  return {
    id: `id-${name}`,
    acct: domain === 'example.org' ? name : `${name}@${domain}`,
    display_name: name[0].toUpperCase() + name.slice(1),
    url: `https://${domain}/@${name}`,
    avatar_static:
      name === 'ben' ? `${SERVER}/media/ben.png` : `https://${domain}/avatars/original/missing.png`,
  };
};

interface Post {
  from: string;
  to: string[];
  text: string;
  /** Seconds after the start; the time the author wrote it. */
  time: number;
  replyTo?: string;
  visibility?: string;
  extra?: Partial<ApiStatus>;
}

export class FakeServer {
  readonly statuses = new Map<string, ApiStatus>();
  private readonly chain = new Map<string, string>();
  readonly notifications: Array<{ id: string; type: string; account: ApiAccount; status: ApiStatus }> = [];
  readonly read = new Set<string>();
  /** Method and path of every request, without the server. */
  readonly requests: string[] = [];
  /** The `Authorization` header of every request, by address. */
  readonly tokens: Array<[string, string | null]> = [];
  /** Answers instead of the server, by path prefix. */
  readonly overrides: Array<[string, () => Response]> = [];
  page = 40;
  private next = 1;

  post({ from, to, text, time, replyTo, visibility = 'direct', extra }: Post): string {
    const id = `s${String(this.next++).padStart(4, '0')}`;
    const mention = (handle: string): string =>
      `<span class="h-card"><a href="${account(handle).url}" class="u-url mention">@<span>${handle.split('@')[1]}</span></a></span>`;
    const status: ApiStatus = {
      id,
      created_at: new Date(at(time)).toISOString(),
      edited_at: null,
      in_reply_to_id: replyTo ?? null,
      visibility,
      content: `<p>${[...to.map(mention), text].join(' ')}</p>`,
      account: account(from),
      mentions: to.map((handle) => ({ ...account(handle), id: `id-${handle}` })),
      media_attachments: [],
      favourited: false,
      favourites_count: 0,
      ...extra,
    };
    this.statuses.set(id, status);
    this.chain.set(id, replyTo ? (this.chain.get(replyTo) ?? replyTo) : id);
    if (from !== ME && to.includes(ME)) this.notify('mention', from, status);
    return id;
  }

  notify(type: string, from: string, status: ApiStatus): void {
    this.notifications.push({
      id: `n${String(this.notifications.length + 1).padStart(4, '0')}`,
      type,
      account: account(from),
      status,
    });
  }

  edit(id: string, text: string, notify = false): void {
    const status = this.statuses.get(id)!;
    status.content = `<p>${text}</p>`;
    status.edited_at = new Date(at(9000)).toISOString();
    if (notify) this.notify('update', `@${status.account.acct}@example.org`, status);
  }

  private visible(status: ApiStatus): boolean {
    return status.account.acct === 'anna' || status.mentions.some((m) => m.acct === 'anna');
  }

  private people(status: ApiStatus): ApiAccount[] {
    const all = new Map<string, ApiAccount>();
    for (const a of [status.account, ...status.mentions]) {
      if (a.acct === 'anna') continue;
      all.set(a.acct, account(a.acct.includes('@') ? `@${a.acct}` : `@${a.acct}@example.org`));
    }
    return [...all.values()];
  }

  private conversations(): unknown[] {
    const found = new Map<string, { last: ApiStatus; accounts: ApiAccount[] }>();
    const direct = [...this.statuses.values()].filter((s) => s.visibility === 'direct' && this.visible(s));
    for (const status of direct.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))) {
      const accounts = this.people(status);
      const key = `${this.chain.get(status.id)} ${accounts.map((a) => a.acct).sort()}`;
      found.set(key, { last: status, accounts });
    }
    return [...found.entries()]
      .reverse()
      .sort(([, a], [, b]) => Date.parse(b.last.created_at) - Date.parse(a.last.created_at))
      .map(([key, { last, accounts }]) => ({
        id: key,
        unread: last.account.acct !== 'anna' && !this.read.has(last.id),
        accounts,
        last_status: last,
      }));
  }

  private context(id: string): unknown {
    const ancestors: ApiStatus[] = [];
    for (let up = this.statuses.get(id)?.in_reply_to_id; up; up = this.statuses.get(up)?.in_reply_to_id) {
      const status = this.statuses.get(up);
      if (!status) break;
      ancestors.unshift(status);
    }
    const descendants: ApiStatus[] = [];
    const walk = (parent: string): void => {
      for (const status of this.statuses.values()) {
        if (status.in_reply_to_id !== parent) continue;
        descendants.push(status);
        walk(status.id);
      }
    };
    walk(id);
    return {
      ancestors: ancestors.filter((s) => this.visible(s)),
      descendants: descendants.filter((s) => this.visible(s)),
    };
  }

  private route(url: URL): Response {
    const path = url.pathname;
    const override = this.overrides.find(([prefix]) => path.startsWith(prefix));
    if (override) return override[1]();
    if (path === '/api/v1/conversations') {
      const from = Number(url.searchParams.get('max_id') ?? 0);
      const all = this.conversations();
      const older = from + this.page < all.length;
      return Response.json(all.slice(from, from + this.page), {
        headers: older
          ? {
              link: `<${SERVER}${path}?limit=40&max_id=${from + this.page}>; rel="next", <${SERVER}${path}?min_id=0>; rel="prev"`,
            }
          : {},
      });
    }
    if (path === '/api/v1/notifications') {
      const types = url.searchParams.getAll('types[]');
      const after = url.searchParams.get('min_id') ?? '';
      const list = this.notifications.filter((n) => types.includes(n.type) && n.id > after);
      const limit = Number(url.searchParams.get('limit'));
      return Response.json((after ? list.slice(0, limit) : list.slice(-limit)).reverse());
    }
    if (path === '/api/v1/accounts/lookup') {
      const acct = url.searchParams.get('acct') ?? '';
      return Response.json(account(`@${acct}`));
    }
    const match = /^\/api\/v1\/statuses\/([^/]+)(\/context|\/favourited_by)?$/.exec(path);
    const status = match ? this.statuses.get(match[1]) : undefined;
    if (!match || !status || !this.visible(status)) return new Response('{"error":"gone"}', { status: 404 });
    if (match[2] === '/context') return Response.json(this.context(status.id));
    if (match[2] === '/favourited_by') return Response.json([account(BEN), account(ME)]);
    return Response.json(status);
  }

  readonly fetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    this.requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    this.tokens.push([url.href, new Headers(init?.headers).get('authorization')]);
    return this.route(url);
  }) as typeof globalThis.fetch;
}
