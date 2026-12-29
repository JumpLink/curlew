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

const handle = ({ acct }: ApiAccount): string => (acct.includes('@') ? `@${acct}` : `@${acct}@example.org`);

interface Post {
  from: string;
  to: string[];
  text: string;
  /** Seconds after the start; the time the author wrote it. */
  time: number;
  replyTo?: string;
  visibility?: string;
  /** Kept out of conversations and notifications, as Mastodon does with a stranger's direct message. */
  held?: boolean;
  extra?: Partial<ApiStatus>;
}

export class FakeServer {
  readonly statuses = new Map<string, ApiStatus>();
  private readonly chain = new Map<string, string>();
  readonly notifications: Array<{
    id: string;
    type: string;
    account: ApiAccount;
    status: ApiStatus;
    filtered?: true;
  }> = [];
  /** Whether the server can hold messages back at all: Mastodon does, GoToSocial has no such list. */
  holds = false;
  /** People the moderation restricted, by handle. */
  readonly limited = new Set<string>();
  readonly read = new Set<string>();
  /** Method and path of every request, without the server. */
  readonly requests: string[] = [];
  /** The `Authorization` header of every request, by address. */
  readonly tokens: Array<[string, string | null]> = [];
  /** Answers instead of the server, by path prefix. */
  readonly overrides: Array<[string, () => Response]> = [];
  page = 40;
  /** What the server says about itself; empty is a server that says nothing. */
  configuration: Record<string, unknown> = {
    statuses: { max_characters: 200, characters_reserved_per_url: 25, max_media_attachments: 2 },
    media_attachments: {
      supported_mime_types: ['image/png', 'image/jpeg', 'video/mp4', 'audio/ogg'],
      image_size_limit: 2_000_000,
      video_size_limit: 1_000_000,
      description_limit: 20,
    },
  };
  /** Local names this server has beside those who wrote. */
  readonly locals = new Set(['anna', 'ben', 'dora']);
  /** People of other servers, by handle; `false` is one this server first has to ask for. */
  readonly remotes = new Map<string, boolean>([[CORA, true]]);
  /** The bodies of what was written, in order. */
  readonly written: Array<Record<string, unknown>> = [];
  /** What happens to the next status: stored without an answer, or never arrived. */
  drop: 'answer' | 'request' | null = null;
  readonly media = new Map<string, { id: string; type: string; url: string | null; description?: string }>();
  private next = 1;

  post({ from, to, text, time, replyTo, visibility = 'direct', held, extra }: Post): string {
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
    if (from !== ME && to.includes(ME)) this.notify('mention', from, status, held);
    return id;
  }

  /** What the server holds back, by the person it is from. */
  private held(): Map<string, typeof this.notifications> {
    const by = new Map<string, typeof this.notifications>();
    for (const n of this.notifications) {
      if (n.filtered) by.set(n.account.id, [...(by.get(n.account.id) ?? []), n]);
    }
    return by;
  }

  notify(type: string, from: string, status: ApiStatus, held = false): void {
    this.notifications.push({
      id: `n${String(this.notifications.length + 1).padStart(4, '0')}`,
      type,
      account: account(from),
      status,
      ...(held ? { filtered: true } : {}),
    });
  }

  edit(id: string, text: string, notify = false): void {
    const status = this.statuses.get(id)!;
    status.content = `<p>${text}</p>`;
    status.edited_at = new Date(at(9000)).toISOString();
    if (notify) this.notify('update', `@${status.account.acct}@example.org`, status);
  }

  /** The people a text names, by the server's own rule: known here, and only those. */
  private named(text: string): string[] {
    const found: string[] = [];
    for (const [, name, server] of text
      .replace(/https?:\/\/\S+/g, '')
      .matchAll(/(?<![\w])@([\w.-]*\w)(?:@([\w.-]*\w))?/g)) {
      const handle = `@${name}@${server ?? 'example.org'}`.toLowerCase();
      const known = handle.endsWith('@example.org')
        ? this.locals.has(handle.split('@')[1])
        : this.remotes.has(handle);
      if (known && !found.includes(handle)) found.push(handle);
    }
    return found;
  }

  private write(id: string, body: Record<string, unknown>, status: ApiStatus): ApiStatus {
    const text = String(body.status);
    const people = this.named(text);
    status.mentions = people.map((handle) => ({ ...account(handle), id: `id-${handle}` }));
    let html = text;
    for (const handle of people) {
      const [, name] = handle.split('@');
      html = html.replace(
        handle,
        `<span class="h-card"><a href="${account(handle).url}" class="u-url mention">@<span>${name}</span></a></span>`,
      );
    }
    status.content = `<p>${html.replaceAll('\n', '<br>')}</p>`;
    status.spoiler_text = String(body.spoiler_text ?? '');
    status.media_attachments = ((body.media_ids ?? []) as string[]).map((m) => this.media.get(m)!);
    this.statuses.set(id, status);
    return status;
  }

  private async change(
    method: string,
    path: string,
    init: RequestInit | undefined,
  ): Promise<Response | null> {
    if (path === '/api/v2/media' && method === 'POST') {
      const form = Buffer.from(init?.body as Uint8Array).toString('latin1');
      const [, name, type] = /name="file"; filename="([^"]*)"\r\nContent-Type: (\S+)\r\n\r\n/.exec(form)!;
      const id = `m${this.media.size + 1}`;
      const words = /name="description"\r\n\r\n([^]*?)\r\n--/.exec(form)?.[1];
      const description =
        words === undefined ? {} : { description: Buffer.from(words, 'latin1').toString('utf8') };
      this.media.set(id, { id, type: type.split('/')[0], url: `${SERVER}/media/${name}`, ...description });
      return Response.json(this.media.get(id));
    }
    const match = /^\/api\/v1\/(statuses|conversations)(?:\/([^/]+))?(?:\/(\w+))?$/.exec(path);
    if (!match) return null;
    const [, kind, id, action] = match;
    if (kind === 'conversations') {
      this.read.add(this.conversations().find((c) => c.id === decodeURIComponent(id))!.last_status.id);
      return Response.json({});
    }
    if (action) {
      const status = this.statuses.get(id)!;
      status.favourited = action === 'favourite';
      status.favourites_count = status.favourited ? 1 : 0;
      return Response.json(status);
    }
    if (method === 'DELETE') {
      return this.statuses.delete(id) ? Response.json({}) : new Response('', { status: 404 });
    }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    this.written.push(body);
    if (method === 'PUT') {
      const status = this.write(id, body, this.statuses.get(id)!);
      status.edited_at = new Date(at(9000)).toISOString();
      return Response.json(status);
    }
    const replyTo = body.in_reply_to_id as string | undefined;
    if (replyTo && !this.statuses.has(replyTo)) return new Response('', { status: 404 });
    if (this.drop === 'request') throw new TypeError('network');
    const posted = this.post({
      from: ME,
      to: [],
      text: '',
      time: 5000 + this.next,
      replyTo,
      visibility: String(body.visibility),
    });
    const status = this.write(posted, body, this.statuses.get(posted)!);
    if (this.drop === 'answer') throw new TypeError('network');
    return Response.json(status);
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

  private conversations(): Array<{ id: string; last_status: ApiStatus }> {
    const found = new Map<string, { last: ApiStatus; accounts: ApiAccount[] }>();
    const held = new Set(this.notifications.filter((n) => n.filtered).map((n) => n.status));
    const direct = [...this.statuses.values()].filter(
      (s) => s.visibility === 'direct' && this.visible(s) && !held.has(s),
    );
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
      const from = url.searchParams.get('account_id');
      const all = url.searchParams.get('include_filtered') === 'true';
      const list = this.notifications.filter(
        (n) =>
          types.includes(n.type) &&
          n.id > after &&
          (all || !n.filtered) &&
          (from === null || n.account.id === from),
      );
      const limit = Number(url.searchParams.get('limit'));
      return Response.json((after ? list.slice(0, limit) : list.slice(-limit)).reverse());
    }
    if (path === '/api/v1/notifications/requests') {
      if (!this.holds) return new Response('{"error":"unknown"}', { status: 404 });
      const requests = [...this.held()].map(([id, list]) => ({
        id: `request-${id}`,
        updated_at: list[list.length - 1].status.created_at,
        notifications_count: String(list.length),
        account: {
          ...list[0].account,
          ...(this.limited.has(handle(list[0].account)) ? { limited: true } : {}),
        },
        last_status: null,
      }));
      return Response.json(requests.reverse());
    }
    if (path === '/api/v1/accounts/lookup') {
      const handle = `@${url.searchParams.get('acct') ?? ''}`;
      const known = handle.endsWith('@example.org')
        ? this.locals.has(handle.split('@')[1])
        : this.remotes.get(handle) === true;
      return known ? Response.json(account(handle)) : new Response('{"error":"unknown"}', { status: 404 });
    }
    if (path === '/api/v2/instance') return Response.json({ configuration: this.configuration });
    if (path === '/api/v2/search') {
      const handle = url.searchParams.get('q') ?? '';
      const found = this.remotes.has(handle);
      if (found) this.remotes.set(handle, true);
      return Response.json({ accounts: found ? [account(handle)] : [] });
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
    const method = init?.method ?? 'GET';
    if (method !== 'GET') {
      const override = this.overrides.find(([prefix]) => `${method} ${url.pathname}`.startsWith(prefix));
      if (override) return override[1]();
      return (await this.change(method, url.pathname, init)) ?? new Response('', { status: 404 });
    }
    return this.route(url);
  }) as typeof globalThis.fetch;
}
