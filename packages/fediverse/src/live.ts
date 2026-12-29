/**
 * Live updates of one account: a socket that says THAT something changed, never what (ADR 0029 §8).
 *
 * The socket listens to notifications and direct messages. Not to `user`, which carries the whole home
 * timeline as well. What the socket does not announce (an own message written in another client, on
 * GoToSocial) is found by a full catch-up every few minutes. The same timer asks the server for its
 * newest notification: that is how a dead connection is noticed, which a silent socket does not show,
 * and how a server without streaming is followed at all.
 */

import { _, errText, fmt } from '@curlew/protocol';
import type { FediverseApi } from './api.ts';

/** The part of a W3C `WebSocket` used here. */
export interface LiveSocket {
  onopen: ((event: never) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: never) => void) | null;
  send(text: string): void;
  close(): void;
}

export type OpenSocket = (url: string, token: string) => LiveSocket;

/** `loggedOut`: the server ended the login, trying again cannot help. */
export type LiveEnd = (reason: string, loggedOut: boolean) => void;

export interface LiveTimes {
  /** How long the socket may take to open before the account is polled instead. */
  openMs: number;
  /** Between two checks with a socket, and without one. */
  checkMs: number;
  pollMs: number;
  /** Between two full catch-ups, whatever the checks say. */
  catchUpMs: number;
  /** How long the socket may lag behind a check before it counts as dead. */
  graceMs: number;
  /** Deletions wait this long for more of them: public posts of other people come here too. */
  deletionMs: number;
}

export const LIVE_TIMES: LiveTimes = {
  openMs: 15_000,
  checkMs: 5 * 60_000,
  pollMs: 60_000,
  catchUpMs: 5 * 60_000,
  graceMs: 10_000,
  deletionMs: 10_000,
};

/** Deleted statuses remembered between two catch-ups. */
const MAX_DELETED = 1000;

/** The notifications the sync reads; any other kind (a new follower) is no message. */
const TYPES = new Set(['mention', 'update', 'favourite']);

/**
 * Where the socket is opened: the address the server names, which may be another host of the same
 * operator, or the server itself. Encrypted, except for a test server on this computer.
 */
export function streamingUrl(server: string, named: string | null): string {
  const home = new URL(server);
  let base = `${home.protocol === 'http:' ? 'ws' : 'wss'}://${home.host}`;
  if (named !== null && home.protocol === 'https:') {
    try {
      const { protocol, host, pathname, username, password } = new URL(named);
      if (protocol === 'wss:' && !username && !password) base = `wss://${host}${pathname.replace(/\/+$/, '')}`;
    } catch {
      // No address at all: the server itself is asked.
    }
  }
  // The first stream has to be in the address: GoToSocial loses one of two that are sent right away.
  return `${base}/api/v1/streaming?stream=user:notification`;
}

/** Ids grow with time on every server, as numbers or as sortable text. */
const isNewer = (id: string, than: string | null): boolean =>
  than === null || id.length > than.length || (id.length === than.length && id > than);

interface StreamEvent {
  event?: unknown;
  payload?: unknown;
}

export class FediverseLive {
  /** Statuses the server said were deleted, for the next catch-up to take. */
  readonly deleted = new Set<string>();
  /** Whether the socket is up; without it the account is polled. */
  streaming = false;
  private readonly api: Pick<FediverseApi, 'notifications' | 'streaming'>;
  private readonly server: string;
  private readonly times: LiveTimes;
  private readonly arrivals = new Set<() => void>();
  private readonly ends = new Set<LiveEnd>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private socket: LiveSocket | null = null;
  private newest: string | null = null;
  private ended: Parameters<LiveEnd> | null = null;
  private closed = false;
  private waitingForDeletions = false;
  private lastCatchUp = Date.now();

  constructor(
    api: Pick<FediverseApi, 'notifications' | 'streaming'>,
    server: string,
    times: Partial<LiveTimes> = {},
  ) {
    this.api = api;
    this.server = server;
    this.times = { ...LIVE_TIMES, ...times };
  }

  /** Throws when the server cannot be reached or refuses the login; a refused socket is no failure. */
  async start(token: string, openSocket: OpenSocket): Promise<void> {
    this.newest = await this.newestNotification();
    const url = streamingUrl(this.server, await this.api.streaming());
    if (this.closed) return;
    this.streaming = await this.open(url, token, openSocket);
    // What arrived while the socket opened was not announced on it; the first catch-up brings it.
    if (this.streaming) this.newest = await this.newestNotification();
    else if (!this.closed) {
      console.warn(
        fmt(_('{server} offers no live updates — new messages are looked for every minute'), {
          server: new URL(this.server).host,
        }),
      );
    }
    this.scheduleCheck();
  }

  onArrival(listener: () => void): () => void {
    this.arrivals.add(listener);
    return () => void this.arrivals.delete(listener);
  }

  /** A connection that ended before anybody listened is reported all the same. */
  onClosed(listener: LiveEnd): void {
    if (this.ended) listener(...this.ended);
    else this.ends.add(listener);
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  private open(url: string, token: string, openSocket: OpenSocket): Promise<boolean> {
    return new Promise((resolve) => {
      let socket: LiveSocket;
      try {
        socket = openSocket(url, token);
      } catch {
        // A token that is no valid subprotocol; its text must not get into a message.
        resolve(false);
        return;
      }
      this.socket = socket;
      let open = false;
      const timeout = this.later(this.times.openMs, () => {
        this.socket = null;
        socket.close();
        resolve(false);
      });
      socket.onopen = () => {
        if (this.socket !== socket) return;
        this.cancel(timeout);
        open = true;
        socket.send(JSON.stringify({ type: 'subscribe', stream: 'direct' }));
        resolve(true);
      };
      socket.onmessage = ({ data }) => this.hear(data);
      socket.onerror = () => {};
      socket.onclose = ({ code }) => {
        this.cancel(timeout);
        if (this.socket !== socket) return resolve(false);
        this.socket = null;
        if (open) this.end(`stream closed (${code})`);
        resolve(false);
      };
    });
  }

  private hear(data: unknown): void {
    let message: StreamEvent;
    try {
      message = JSON.parse(String(data)) as StreamEvent;
      if (message.event === 'notification') {
        const { id, type } = JSON.parse(String(message.payload)) as { id: string; type: string };
        if (!TYPES.has(type)) return;
        if (isNewer(id, this.newest)) this.newest = id;
      }
    } catch {
      // Not ours to understand; the next check finds what it may have said.
      return;
    }
    if (message.event === 'notification' || message.event === 'conversation') this.arrive();
    else if (message.event === 'delete') this.forget(String(message.payload));
  }

  private forget(statusId: string): void {
    if (this.deleted.size < MAX_DELETED) this.deleted.add(statusId);
    if (this.waitingForDeletions) return;
    this.waitingForDeletions = true;
    this.later(this.times.deletionMs, () => {
      this.waitingForDeletions = false;
      this.arrive();
    });
  }

  private arrive(): void {
    if (this.closed) return;
    for (const listener of this.arrivals) listener();
  }

  private scheduleCheck(): void {
    this.later(this.streaming ? this.times.checkMs : this.times.pollMs, () => {
      this.check().then(
        () => this.scheduleCheck(),
        (err: unknown) => this.end(errText(err), (err as { loggedOut?: unknown }).loggedOut === true),
      );
    });
  }

  private async check(): Promise<void> {
    const id = await this.newestNotification();
    if (id !== null && isNewer(id, this.newest)) {
      if (this.streaming) {
        await new Promise<void>((resolve) => void this.later(this.times.graceMs, resolve));
        if (isNewer(id, this.newest)) throw new Error('stream went silent');
      } else {
        this.newest = id;
        this.lastCatchUp = Date.now();
        this.arrive();
      }
    }
    if (Date.now() - this.lastCatchUp >= this.times.catchUpMs) {
      this.lastCatchUp = Date.now();
      this.arrive();
    }
  }

  private async newestNotification(): Promise<string | null> {
    return (await this.api.notifications(null))[0]?.id ?? null;
  }

  private end(reason: string, loggedOut = false): void {
    if (this.closed) return;
    this.close();
    this.ended = [reason, loggedOut];
    for (const listener of this.ends) listener(reason, loggedOut);
  }

  private later(ms: number, run: () => void): ReturnType<typeof setTimeout> | null {
    if (this.closed) return null;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private cancel(timer: ReturnType<typeof setTimeout> | null): void {
    if (timer === null) return;
    clearTimeout(timer);
    this.timers.delete(timer);
  }
}
