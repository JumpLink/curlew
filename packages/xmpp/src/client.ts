// xmpp.js ships no types; the declarations must reach every program that bundles this package.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./xmpp-js.d.ts" />
/**
 * The real client: xmpp.js composed from its parts, with only what a read-only archive reader
 * needs — the one file that touches the network, so the tests never do.
 *
 * Composed by hand instead of `@xmpp/client` because three of that bundle's defaults are wrong
 * here: it verifies the direct-TLS certificate against the SRV target instead of the XMPP
 * domain, it would upgrade a plain socket with a STARTTLS gjsify 0.52.0 cannot do, and it adds
 * SASL2/FAST/stream management whose state curlew would then have to keep.
 *
 * What goes over the wire, and what never does, for the sync handle (`createXmppClient`): the
 * stream, SASL, resource binding, and IQ queries (roster, bookmarks, disco, MAM). NO presence —
 * so the server treats the session as unavailable: no messages are routed to it, offline
 * messages stay queued for the user's real clients, and contacts see nothing. No chat markers,
 * no receipts, no messages. The only stanzas curlew answers are IQs the server sends it (ping),
 * because RFC 6120 §8.2.3 requires an answer to every IQ.
 *
 * The write handle (`createXmppLink`) is the same connection with three more methods — send a
 * chat message, enable carbons, send the follow presence (available, show=away, priority -1) — and is typed apart: nothing that
 * holds an `XmppApi` can reach them (ADR 0004 §5). No stream management (XEP-0198): a message
 * written just as the connection drops is not retransmitted; the archive tells whether it landed.
 */

import { Client, jid as makeJid } from '@xmpp/client-core';
import iqCallee from '@xmpp/iq/callee.js';
import iqCaller from '@xmpp/iq/caller.js';
import middleware from '@xmpp/middleware';
import resourceBinding from '@xmpp/resource-binding';
import sasl from '@xmpp/sasl';
import plain from '@xmpp/sasl-plain';
import scramSha1 from '@xmpp/sasl-scram-sha-1';
import streamFeatures from '@xmpp/stream-features';
import tcp from '@xmpp/tcp';
import ConnectionTLS from '@xmpp/tls/lib/Connection.js';
import TlsSocket from '@xmpp/tls/lib/Socket.js';
import websocket from '@xmpp/websocket';
import xml, { type Element } from '@xmpp/xml';
import SASLFactory from 'saslmechanisms';
import { readFileSync } from 'node:fs';
import tls from 'node:tls';
import { MESSAGES } from './messages.ts';
import {
  type JoinedRoom,
  type MamPage,
  type MamQuery,
  type XmppApi,
  type XmppLink,
  XmppQueryError,
} from './api.ts';
import { encryptedChatMessage, type EncryptedStanza } from './omemo-stanza.ts';
import {
  type DiscoveryDeps,
  discoverEndpoints,
  type Endpoint,
  chooseMechanism,
  parseService,
} from './transport.ts';
import {
  affiliationQuery,
  type ArchivedEntry,
  bareJid,
  bookmarksQuery,
  carbonsEnable,
  chatMessage,
  correctionMessage,
  reactionMessage,
  retractionMessage,
  discoInfoQuery,
  domainOf,
  followPresence,
  isArrivalHint,
  joinPresence,
  leavePresence,
  legacyBookmarksQuery,
  mamQuery,
  NS,
  type OccupantPresence,
  parseAffiliationList,
  parseBookmarks,
  parseDiscoFeatures,
  parseFin,
  parseLegacyBookmarks,
  parseMamResult,
  parseOccupantPresence,
  parseRoomInfo,
  parseRoster,
  parseVcardPhoto,
  type ReplyRef,
  type RoomInfo,
  rosterQuery,
  vcardQuery,
} from './stanza.ts';
import {
  discoItemsQuery,
  parseDiscoItems,
  parseUploadService,
  parseUploadSlot,
  type SlotRequest,
  type UploadService,
  type UploadBody,
  type UploadSlot,
  NS_UPLOAD,
  uploadSlotRequest,
} from './upload.ts';

export interface XmppLogin {
  /** The account's bare JID. */
  jid: string;
  password: string;
  /** The server address the user gave, or null to discover it from the domain. */
  service: string | null;
}

export interface ClientOptions {
  login: XmppLogin;
  /** A PEM file with an extra CA to trust (a self-hosted server with its own CA). */
  caFile: string | null;
}

/** Connect, authenticate and bind — resolves with a ready read-only connection or rejects. */
export type ClientFactory = (options: ClientOptions) => Promise<XmppApi>;

/** The same, for the handle that may write. Only a grant-opened session calls this. */
export type LinkFactory = (options: ClientOptions) => Promise<XmppLink>;

const NS_TLS = 'urn:ietf:params:xml:ns:xmpp-tls';
const CONNECT_TIMEOUT_MS = 20_000;
const QUERY_TIMEOUT_MS = 60_000;
const CLOSE_TIMEOUT_MS = 2_000;
/** One file's PUT; a stalled upload must not hold the window's send for ever. */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;
/** A followed link idle this long is probed with a ping; one that does not answer is dead. */
const PING_IDLE_MS = 30_000;
const PING_TIMEOUT_MS = 15_000;
/**
 * How long a room has to confirm a join. Presence is answered with presence, not an IQ, so there
 * is nothing that fails by itself: a room that stays silent has to be given up on, or the send
 * waiting behind it never returns.
 */
const JOIN_TIMEOUT_MS = 20_000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Direct TLS whose certificate is checked against the XMPP domain (XEP-0368), not the host. */
function directTlsTransport(servername: string, ca: string | undefined): unknown {
  class DomainTlsSocket extends TlsSocket {
    override connect(params: Record<string, unknown>): void {
      this._attachSocket(
        tls.connect({ ...params, servername, ALPNProtocols: ['xmpp-client'], ...(ca ? { ca } : {}) }),
      );
    }
  }
  class Transport extends ConnectionTLS {}
  (Transport.prototype as unknown as { Socket: unknown }).Socket = DomainTlsSocket;
  return Transport;
}

/** The reason a query failed, as the RFC 6120 condition — never the stanza, which may quote data. */
function queryError(err: unknown): Error {
  const condition = (err as { condition?: unknown })?.condition;
  if (typeof condition === 'string') return new XmppQueryError(condition);
  return err instanceof Error ? err : new Error(String(err));
}

function loginError(err: unknown, jid: string): Error {
  const condition = (err as { condition?: unknown })?.condition;
  if (
    condition === 'not-authorized' ||
    condition === 'credentials-expired' ||
    condition === 'account-disabled'
  ) {
    return new Error(
      `the server refused the login for ${jid} (${condition}) — check the address and password`,
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * The PEP read behind `XmppLink.pepGet`, on its own so a test can drive it through the real
 * `@xmpp/iq` caller.
 *
 * `iq.get` already resolves to the child it asked for — the `<pubsub>` of the result, not the
 * `<iq>`. Looking for a `<pubsub>` inside it again found nothing, so every device list read as
 * empty: the send path took every OMEMO peer for one without OMEMO and sent in the clear, and
 * the own-device upkeep republished the account's list with only this device in it.
 */
export async function pepRead(
  iq: Pick<ReturnType<typeof iqCaller>, 'get'>,
  to: string | undefined,
  payload: Element,
): Promise<Element | undefined> {
  try {
    const pubsub: Element | undefined = await iq.get(payload, to, QUERY_TIMEOUT_MS);
    return pubsub?.is('pubsub', NS.pubsub) ? pubsub : undefined;
  } catch (err) {
    const error = queryError(err);
    if (
      error instanceof XmppQueryError &&
      (error.condition === 'item-not-found' || error.condition === 'not-allowed')
    ) {
      return undefined;
    }
    throw error;
  }
}

let queryCounter = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(queryCounter++).toString(36)}`;

/** Exported for the tests, which hand it a fake entity and a fake `iqCaller`. */
export class XmppConnection implements XmppLink {
  readonly jid: string;
  private readonly entity: Client;
  private readonly iq: ReturnType<typeof iqCaller>;
  private closed = false;
  private readonly arrivals = new Set<() => void>();
  private readonly deadListeners = new Set<(reason: string) => void>();
  private lastHeard = Date.now();
  private keepAlive: ReturnType<typeof setInterval> | undefined;
  /** The upload service, found once per connection. */
  private uploadService: Promise<{ jid: string } & UploadService> | undefined;

  constructor(jid: string, entity: Client, iq: ReturnType<typeof iqCaller>) {
    this.jid = jid;
    this.entity = entity;
    this.iq = iq;
    entity.on('stanza', (stanza: Element) => {
      this.lastHeard = Date.now();
      if (this.arrivals.size === 0 || !isArrivalHint(stanza)) return;
      for (const listener of [...this.arrivals]) listener();
    });
  }

  /**
   * A TCP connection that dies without a FIN (a changed network, a sleeping router) raises no
   * event, and the follow session would sit silent for hours. So an idle link is pinged
   * (XEP-0199); a server that answers with an error is alive, one that does not answer is not.
   */
  private startKeepAlive() {
    if (this.keepAlive !== undefined) return;
    this.keepAlive = setInterval(() => {
      if (this.closed || Date.now() - this.lastHeard < PING_IDLE_MS) return;
      this.iq
        .get(xml('ping', { xmlns: NS.ping }), undefined, PING_TIMEOUT_MS)
        .then(() => {
          this.lastHeard = Date.now();
        })
        .catch((err: unknown) => {
          if (typeof (err as { condition?: unknown })?.condition === 'string') {
            this.lastHeard = Date.now();
            return;
          }
          for (const listener of [...this.deadListeners]) listener('the connection stopped answering');
        });
    }, PING_IDLE_MS);
  }

  async sendChat(to: string, id: string, body: string, oobUrl?: string, reply?: ReplyRef, group?: boolean) {
    await this.entity.send(chatMessage({ to, id, body, oobUrl, ...(reply ? { reply } : {}), group }));
  }

  async sendReaction(to: string, id: string, target: string, emojis: readonly string[], group?: boolean) {
    await this.entity.send(reactionMessage({ to, id, target, emojis, group }));
  }

  async sendCorrection(to: string, id: string, target: string, body: string, group?: boolean) {
    await this.entity.send(correctionMessage({ to, id, target, body, group }));
  }

  async sendRetraction(to: string, id: string, target: string, group?: boolean) {
    await this.entity.send(retractionMessage({ to, id, target, group }));
  }

  async sendEncrypted(
    to: string,
    id: string,
    encrypted: EncryptedStanza,
    fallback?: string,
    reply?: ReplyRef,
    group?: boolean,
  ) {
    await this.entity.send(
      encryptedChatMessage({
        to,
        id,
        encrypted,
        ...(fallback === undefined ? {} : { fallback }),
        ...(reply ? { reply } : {}),
        group,
      }),
    );
  }

  async roomInfo(jid: string): Promise<RoomInfo | null> {
    return this.query(async () =>
      parseRoomInfo(jid, await this.iq.get(discoInfoQuery(), bareJid(jid), QUERY_TIMEOUT_MS)),
    );
  }

  /**
   * Enter the room and wait for its own presence back (status 110), collecting the occupants it
   * lists on the way.
   *
   * Presence has no IQ to await, so the join is a listener with a timeout rather than a request:
   * a room that neither confirms nor refuses would otherwise leave the send hanging for ever.
   * The listener is removed in `finally`, so a second join over the same connection does not see
   * the first one's stanzas.
   */
  async joinRoom(room: string, nick: string): Promise<JoinedRoom> {
    const bare = bareJid(room);
    const info = await this.roomInfo(bare);
    if (info === null) throw new Error(MESSAGES.notARoom(bare));
    const occupants: OccupantPresence[] = [];
    let settle: ((value: OccupantPresence) => void) | undefined;
    let fail: ((reason: Error) => void) | undefined;
    const onStanza = (stanza: Element) => {
      const presence = parseOccupantPresence(stanza, bare);
      if (presence === null) return;
      if (presence.error !== null) {
        fail?.(new Error(MESSAGES.joinRefused(bare, presence.error)));
        return;
      }
      if (presence.gone) return;
      occupants.push(presence);
      if (presence.self) settle?.(presence);
    };
    this.entity.on('stanza', onStanza);
    try {
      const joined = new Promise<OccupantPresence>((resolve, reject) => {
        settle = resolve;
        fail = reject;
      });
      await this.entity.send(joinPresence(bare, nick));
      const self = await withTimeout(joined, JOIN_TIMEOUT_MS, `joining ${bare}`);
      // The room's own nick for us, not the one asked for: it resolves conflicts itself, and the
      // archive's copy of our messages carries the nick it handed out.
      return { info, nick: self.nick, occupants: [...occupants] };
    } finally {
      this.entity.removeListener('stanza', onStanza);
    }
  }

  async leaveRoom(room: string, nick: string): Promise<void> {
    await this.entity.send(leavePresence(room, nick));
  }

  /**
   * The three affiliations that may read a members-only room, as real bare JIDs.
   *
   * A list the room refuses (we are not an admin there) is not an error: it leaves the members we
   * do know, and whether that is enough to encrypt is the send path's decision, not this one's.
   */
  async roomMembers(room: string): Promise<string[]> {
    const bare = bareJid(room);
    const found = new Set<string>();
    for (const affiliation of ['owner', 'admin', 'member']) {
      try {
        const answer = await this.iq.get(affiliationQuery(affiliation), bare, QUERY_TIMEOUT_MS);
        for (const jid of parseAffiliationList(answer)) found.add(jid);
      } catch {
        // `forbidden` for a non-admin, `not-allowed` for a room that keeps no such list.
      }
    }
    return [...found];
  }

  /**
   * A PEP read. `item-not-found` and `not-allowed` are answered with undefined rather than an
   * error: both mean "nothing published here", which is the ordinary state of a contact who does
   * not use OMEMO, and the caller has nothing different to do for either.
   */
  async pepGet(jid: string, payload: Element): Promise<Element | undefined> {
    return pepRead(this.iq, jid === this.jid ? undefined : jid, payload);
  }

  /** The domain's own disco#info, then each of its items': the first that offers file upload. */
  private async findUploadService(): Promise<{ jid: string } & UploadService> {
    const domain = domainOf(this.jid);
    const candidates = [domain];
    try {
      candidates.push(...parseDiscoItems(await this.iq.get(discoItemsQuery(), domain, QUERY_TIMEOUT_MS)));
    } catch {
      // A server that lists no items may still offer the service itself.
    }
    for (const jid of candidates) {
      try {
        const service = parseUploadService(await this.iq.get(discoInfoQuery(), jid, QUERY_TIMEOUT_MS));
        if (service !== null) return { jid, ...service };
      } catch {
        // Not every item answers disco#info; the next may be the one.
      }
    }
    throw new Error(MESSAGES.noUploadService(domain));
  }

  async uploadSlot(request: SlotRequest): Promise<UploadSlot> {
    this.uploadService ??= this.findUploadService();
    let service: { jid: string } & UploadService;
    try {
      service = await this.uploadService;
    } catch (err) {
      this.uploadService = undefined;
      throw err;
    }
    if (service.maxBytes !== null && request.size > service.maxBytes) {
      throw new Error(MESSAGES.uploadTooLarge(request.filename, service.maxBytes));
    }
    let answer: Element | undefined;
    try {
      // Not `iq.get`: it returns the child NAMED like the request (`request`), but the answer is a `slot`.
      const result = await this.iq.request(
        xml('iq', { type: 'get', to: service.jid }, uploadSlotRequest(request)),
        QUERY_TIMEOUT_MS,
      );
      answer = result.getChild('slot', NS_UPLOAD);
    } catch (err) {
      throw new Error(MESSAGES.uploadRefused(request.filename, queryError(err).message));
    }
    const slot = parseUploadSlot(answer);
    if (slot === null) throw new Error(MESSAGES.uploadBadSlot(request.filename));
    return slot;
  }

  async putFile(slot: UploadSlot, file: UploadBody): Promise<void> {
    // `parseUploadSlot` checked this already; the PUT carries credentials, so it is checked twice.
    if (!slot.putUrl.startsWith('https://')) throw new Error(MESSAGES.uploadBadSlot(file.filename));
    const response = await withTimeout(
      fetch(slot.putUrl, {
        method: 'PUT',
        headers: { ...slot.headers, 'Content-Type': file.contentType },
        // A file read from disk is never backed by a SharedArrayBuffer, which is all the cast drops.
        body: file.bytes as Uint8Array<ArrayBuffer>,
        // The slot named this URL; following a redirect would send the headers somewhere it did not.
        redirect: 'manual',
      }),
      UPLOAD_TIMEOUT_MS,
      'uploading the file',
    );
    if (response.status < 200 || response.status > 299) {
      throw new Error(MESSAGES.uploadRefused(file.filename, `HTTP ${response.status}`));
    }
  }

  /** Runs one IQ and reports a failure as its RFC 6120 condition, never the stanza. */
  private async query<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      throw queryError(err);
    }
  }

  async pepSet(payload: Element): Promise<void> {
    await this.query(() => this.iq.set(payload, undefined, QUERY_TIMEOUT_MS));
  }

  async goAvailable() {
    // Without carbons a priority -1 session receives nothing live; following would be a lie.
    await this.query(() => this.iq.set(carbonsEnable(), undefined, QUERY_TIMEOUT_MS));
    await this.entity.send(followPresence());
    this.startKeepAlive();
  }

  onArrival(listener: () => void) {
    this.arrivals.add(listener);
    return () => {
      this.arrivals.delete(listener);
    };
  }

  onClosed(listener: (reason: string) => void) {
    let told = false;
    const once = (reason: string) => {
      if (told || this.closed) return;
      told = true;
      listener(reason);
    };
    this.deadListeners.add(once);
    this.entity.on('offline', () => once('the connection was closed'));
    this.entity.on('error', (err: unknown) => {
      const condition = (err as { condition?: unknown })?.condition;
      once(typeof condition === 'string' ? condition : 'the connection failed');
    });
  }

  async roster() {
    return this.query(async () => parseRoster(await this.iq.get(rosterQuery(), undefined, QUERY_TIMEOUT_MS)));
  }

  async bookmarks() {
    try {
      return parseBookmarks(await this.iq.get(bookmarksQuery(), undefined, QUERY_TIMEOUT_MS));
    } catch {
      // No PEP bookmarks node: the older private-storage bookmarks, else none.
    }
    try {
      const query = await this.iq.get(legacyBookmarksQuery(), undefined, QUERY_TIMEOUT_MS);
      return parseLegacyBookmarks(query.getChild('storage', NS.legacyBookmarks));
    } catch {
      return [];
    }
  }

  async features(jid: string) {
    return this.query(async () => parseDiscoFeatures(await this.iq.get(discoInfoQuery(), jid, QUERY_TIMEOUT_MS)));
  }

  async avatar(jid: string) {
    try {
      return parseVcardPhoto(await this.iq.get(vcardQuery(), jid, QUERY_TIMEOUT_MS));
    } catch (err) {
      const error = queryError(err);
      // No vCard, or one we may not read: no picture, not a failure.
      if (
        error instanceof XmppQueryError &&
        ['item-not-found', 'service-unavailable', 'forbidden', 'not-allowed', 'feature-not-implemented'].includes(
          error.condition,
        )
      ) {
        return null;
      }
      throw error;
    }
  }

  async mam(query: MamQuery): Promise<MamPage> {
    const queryId = nextId('mam');
    const own = query.archive === null;
    const archive = { jid: own ? this.jid : bareJid(query.archive ?? ''), own };
    const entries: ArchivedEntry[] = [];
    // Results arrive as <message> stanzas BEFORE the IQ result that ends the query, and xmpp.js
    // emits elements synchronously in arrival order: collected here, complete when it resolves.
    const onStanza = (stanza: Element) => {
      const entry = parseMamResult(stanza, queryId, archive);
      if (entry) entries.push(entry);
    };
    this.entity.on('stanza', onStanza);
    try {
      const iq = xml(
        'iq',
        { type: 'set', id: nextId('iq'), ...(own ? {} : { to: query.archive ?? undefined }) },
        mamQuery({ queryId, ...query }),
      );
      const result = await this.iq.request(iq, QUERY_TIMEOUT_MS);
      return { entries, complete: parseFin(result.getChild('fin', NS.mam)).complete };
    } catch (err) {
      throw queryError(err);
    } finally {
      this.entity.removeListener('stanza', onStanza);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.keepAlive);
    try {
      // Send </stream:stream> and give the server a moment to close its side.
      await withTimeout(
        this.entity._closeStream(CLOSE_TIMEOUT_MS),
        CLOSE_TIMEOUT_MS + 500,
        'closing the stream',
      );
    } catch {
      // A server that does not answer the close is gone either way.
    }
    destroySocket(this.entity);
  }
}

/**
 * Tear the socket down once the stream is closed.
 *
 * Destroying rather than ending it is deliberate and not a workaround: the stream above is the
 * graceful XMPP close, and a socket left half-open past it holds the fd. An `end()` that a peer
 * never answers would wait out `CLOSE_TIMEOUT_MS` for nothing. The original reason for the
 * destroy — that on 0.49.0 a TLS socket sent no `close_notify` and emitted no `'close'`, so
 * xmpp.js's `stop()` hung on a direct-TLS connection (gjsify#1837) — is gone, and the direct-TLS
 * stall that outlived it (gjsify#1958) never reached this point at all: it hung in `start()`,
 * long before a stream was ever opened to be closed. What is left is not a workaround; the destroy
 * is what closes this path on both runtimes, and it costs nothing.
 */
function destroySocket(entity: Client): void {
  const socket = entity.socket;
  entity.removeAllListeners('stanza');
  if (!socket) return;
  try {
    if (socket.socket?.destroy) socket.socket.destroy();
    else if (socket.destroy) socket.destroy();
    else socket.end();
  } catch {
    // Already gone.
  }
}

async function connectEndpoint(
  endpoint: Endpoint,
  options: ClientOptions,
  ca: string | undefined,
): Promise<XmppLink> {
  const bare = bareJid(options.login.jid);
  const domain = domainOf(bare);
  const local = bare.slice(0, bare.indexOf('@'));
  const entity = new Client({ service: endpoint.uri, domain });
  entity.jid = makeJid(local, domain);
  let lastError: unknown = null;
  // An EventEmitter without an 'error' listener throws; xmpp.js reports socket trouble there.
  entity.on('error', (err: unknown) => {
    lastError = err;
  });

  if (endpoint.kind === 'direct-tls') entity.transports.push(directTlsTransport(domain, ca));
  else if (endpoint.kind === 'websocket') websocket({ entity });
  else tcp({ entity });

  const mw = middleware({ entity });
  const features = streamFeatures({ middleware: mw });
  const caller = iqCaller({ middleware: mw, entity });
  iqCallee({ middleware: mw, entity }).get('urn:xmpp:ping', 'ping', () => ({}));

  // Registration order is priority order: STARTTLS before SASL.
  features.use('starttls', NS_TLS, async ({ entity: e }, next) => {
    if (e.isSecure()) return next();
    // The upgrade works on both runtimes: gjsify#1837 wired `tls.connect({ socket })`, and
    // `app/tests/unit/xmpp/tls.spec.ts` pins it. The path as a whole — the peer's first bytes
    // after the upgrade — additionally needed gjsify#1958; see the measurement in `transport.ts`.
    const answer = await e.sendReceive(xml('starttls', { xmlns: NS_TLS }));
    if (!answer.is('proceed', NS_TLS)) throw new Error('the server refused STARTTLS');
    const upgraded = new TlsSocket();
    upgraded.connect({ socket: e.socket, host: domain, servername: domain, ...(ca ? { ca } : {}) });
    await new Promise<void>((resolve, reject) => {
      upgraded.once('connect', () => resolve());
      upgraded.once('error', (err) => reject(err));
    });
    e._attachSocket(upgraded);
    await e.restart();
  });

  const factory = new SASLFactory();
  scramSha1(factory);
  plain(factory);
  sasl({ streamFeatures: features, saslFactory: factory }, async (authenticate, mechanisms, _fast, e) => {
    // A WebSocket to localhost counts as "secure" to xmpp.js; it is not encrypted, so decide
    // from the scheme.
    const encrypted = endpoint.kind === 'websocket' ? endpoint.uri.startsWith('wss:') : e.isSecure();
    const mechanism = chooseMechanism(mechanisms, { encrypted, host: endpoint.host });
    await authenticate({ username: local, password: options.login.password }, mechanism);
  });
  resourceBinding(
    { streamFeatures: features, iqCaller: caller },
    `curlew-${Math.random().toString(36).slice(2, 10)}`,
  );

  try {
    await withTimeout(entity.start(), CONNECT_TIMEOUT_MS, `connecting to ${endpoint.uri}`);
  } catch (err) {
    destroySocket(entity);
    throw loginError(lastError ?? err, bare);
  }
  return new XmppConnection(bare, entity, caller);
}

/** DNS SRV and the host-meta document, over whatever node:dns and fetch the runtime has. */
export const networkDiscovery: DiscoveryDeps = {
  async resolveSrv(name) {
    const dns = await import('node:dns/promises');
    return dns.resolveSrv(name);
  },
  async fetchJson(url) {
    const response = await withTimeout(fetch(url, { redirect: 'follow' }), 10_000, `fetching ${url}`);
    return response.ok ? response.json() : null;
  },
};

/** Candidate endpoints for a login. Every kind works on both runtimes; see `transport.ts`. */
export async function endpointsFor(
  login: XmppLogin,
  discovery: DiscoveryDeps = networkDiscovery,
): Promise<Endpoint[]> {
  return login.service
    ? [parseService(login.service)]
    : await discoverEndpoints(domainOf(login.jid), discovery);
}

/**
 * Try each endpoint until one connects. A login refusal stops at once: the password is the
 * same on every endpoint, and retrying it elsewhere only multiplies failed-login counters.
 */
export const createXmppLink: LinkFactory = async (options) => {
  const ca = options.caFile ? readFileSync(options.caFile, 'utf8') : undefined;
  const endpoints = await endpointsFor(options.login);
  let failure: Error | null = null;
  for (const endpoint of endpoints) {
    try {
      return await connectEndpoint(endpoint, options, ca);
    } catch (err) {
      failure = err instanceof Error ? err : new Error(String(err));
      if (/refused the login|refusing to log in|no login mechanism/.test(failure.message)) throw failure;
    }
  }
  throw failure ?? new Error(`no way to reach the server of ${options.login.jid}`);
};

/** The read-only face of a link: a new object, so a cast of it cannot reach the write methods. */
export function readOnly(link: XmppApi): XmppApi {
  return {
    jid: link.jid,
    roster: () => link.roster(),
    bookmarks: () => link.bookmarks(),
    features: (jid) => link.features(jid),
    avatar: (jid) => link.avatar(jid),
    mam: (query) => link.mam(query),
    close: () => link.close(),
  };
}

/** The sync handle: connects like `createXmppLink` and hands back only the reading half. */
export const createXmppClient: ClientFactory = async (options) => readOnly(await createXmppLink(options));
