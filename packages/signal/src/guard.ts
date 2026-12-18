/**
 * Read-only through a gate, not through good intentions.
 *
 * Everything curlew could ever SEND to Signal passes through one function: the `fetch` of a
 * libsignal chat connection (an HTTP-shaped request over Signal's pinned WebSocket). Every holder
 * of such a `fetch` in this package is wrapped: the link gets `guardedFetch('link', …)`, the sync
 * gets no fetch at all, and a granted send gets `sendFetch(…)` — the per-permit gate at the
 * bottom of this file. Both allowlists are FAIL-CLOSED: a request that is not named is refused
 * before it reaches libsignal.
 *
 * What a linked device must send, verified in Signal-Desktop (`ts/textsecure/AccountManager`,
 * `WebAPI`, `MessageReceiver`) and libsignal (`node/ts/net/Chat.ts`):
 *
 * - at link time: `PUT /v1/devices/link` (the device's password, registration id, encrypted name,
 *   signed and last-resort Kyber pre-keys) and `PUT /v2/keys?identity=aci` (one-time pre-keys; a
 *   device without them still receives, senders fall back to the last-resort key);
 * - during a sync: the acknowledgement of each delivered envelope (a WebSocket response, not a
 *   request — libsignal's `ChatServerMessageAck`; without it the server keeps the message and
 *   redelivers it), and libsignal's own keep-alives.
 *
 * What a linked device does NOT have to send, and curlew therefore never sends: delivery and
 * read receipts, typing indicators, sync requests to the phone (contacts, groups, configuration),
 * retry requests for undecryptable messages (`DecryptionErrorMessage`), profile fetches, signed
 * pre-key rotation and one-time key refills. The one group fetch there is — a group's NAME — has its
 * own gate at the bottom of this file and is not reachable from `link` or `sync` either. Widen this list only with a test naming the
 * request and a reason in this comment. A granted message send is not on it either: it never
 * becomes reachable from `link` or `sync`, only from a permit (see the send gate below).
 */

export type GatePhase = 'link' | 'sync';

export interface ChatRequestLike {
  verb: string;
  path: string;
  headers: ReadonlyArray<[string, string]>;
  body?: Uint8Array;
}

const ALLOWED: Record<GatePhase, ReadonlyArray<{ verb: string; path: RegExp; why: string }>> = {
  link: [
    { verb: 'PUT', path: /^\/v1\/devices\/link$/, why: 'register this device with the code the phone sent' },
    { verb: 'PUT', path: /^\/v2\/keys\?identity=aci$/, why: 'publish one-time pre-keys once' },
  ],
  sync: [],
};

export class ReadOnlyViolation extends Error {
  constructor(phase: GatePhase, request: ChatRequestLike) {
    super(`curlew is read-only: refused ${request.verb} ${request.path.split('?')[0]} during ${phase}`);
    this.name = 'ReadOnlyViolation';
  }
}

/** Throws unless the request is on the allowlist of `phase`. */
export function checkRequest(phase: GatePhase, request: ChatRequestLike): void {
  const allowed = ALLOWED[phase].some((rule) => rule.verb === request.verb && rule.path.test(request.path));
  if (!allowed) throw new ReadOnlyViolation(phase, request);
}

export interface ChatResponseLike {
  status: number;
  message?: string;
  body?: Uint8Array;
}

export type ChatFetch = (request: ChatRequestLike) => Promise<ChatResponseLike>;

/** Wrap a connection's `fetch` in the gate. */
export function guardedFetch(phase: GatePhase, fetch: ChatFetch): ChatFetch {
  return async (request) => {
    checkRequest(phase, request);
    return fetch(request);
  };
}

// ── the send gate ───────────────────────────────────────────────────────

/**
 * A granted send does NOT widen the phases above: it gets a SECOND gate, built per permit in
 * `openSender`, over its own chat connection. `sync` stays empty, so the receive session has no
 * reachable send endpoint whatever the grants say — the only way to reach one is to hold a permit.
 *
 * What a plain-text 1:1 send needs, and all it is allowed:
 *
 * - `GET /v2/keys/{aci}/{device|*}` — the recipient's pre-key bundles, to start a session with a
 *   device curlew has never written to. Allowed only for a service id the permit names (plus the
 *   user's own ACI, which the caller puts in the permitted list for the sync transcript).
 * - `PUT /v1/messages/{aci}` — the encrypted message itself, again only to a permitted service id.
 *   The own ACI is permitted so the user's other devices get the `SyncMessage.Sent` transcript;
 *   without it the phone never shows what curlew wrote.
 *
 * A permit that names a GROUP (`group:<base64 id>`) needs two more, and nothing beyond them
 * (ADR 0024):
 *
 * - `GET /v1/certificate/delivery` — this device's sealed-sender certificate. A multi-recipient
 *   envelope is unidentified by construction, so there is no authenticated socket to stand for
 *   the sender and the certificate has to. It names this account only, and only to the server
 *   that issued it.
 * - the member devices' pre-keys and the sender-key distribution message that starts their chain
 *   — the same two paths as a 1:1 send, for service ids NO grant spells out. Those come from the
 *   group service's own answer, not from the caller: `admit` below takes the member list the
 *   group service returned for a group the permit names, and widens the gate to exactly it. An
 *   agent holding one group grant therefore reaches the people in that group and nobody else.
 *
 * Everything else is refused, including the link endpoints `ALLOWED.link` names: a send handle
 * must not be able to re-register the device. Profile fetches, receipts, typing indicators and
 * key refills stay unreachable from here too — widen this only with a test naming the request.
 */

/** A service id in a Signal path: the bare ACI UUID. curlew sends to ACIs, never to a PNI. */
const SERVICE_ID = String.raw`[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}`;

const PRE_KEYS = new RegExp(String.raw`^/v2/keys/(${SERVICE_ID})/(?:\*|\d+)(?:\?.*)?$`, 'i');
const SEND = new RegExp(String.raw`^/v1/messages/(${SERVICE_ID})(?:\?.*)?$`, 'i');

/** The prefix of a chat id that names a group rather than a person (`map.ts` owns the form). */
const GROUP_TARGET = 'group:';

/** This device's sealed-sender certificate; reachable only for a permit that names a group. */
const CERT_DELIVERY = /^\/v1\/certificate\/delivery(?:\?includeE164=(?:true|false))?$/;

/**
 * `GET /v4/attachments/form/upload` — where to put an encrypted attachment (CDN, key, signed URL).
 * It names nobody and changes nothing on the account; the ciphertext itself goes to the CDN over
 * HTTPS, never through this socket. Needed to send a file (Signal-Desktop `getAttachmentUploadForm`).
 */
const UPLOAD_FORM = /^\/v4\/attachments\/form\/upload(?:\?uploadLength=\d+)?$/;

export class SendViolation extends Error {
  constructor(reason: string) {
    super(`curlew refused to send: ${reason}`);
    this.name = 'SendViolation';
  }
}

/**
 * The people a GROUP send may reach, as the group service named them — the one part of the gate
 * that is not decided before the handle is opened (ADR 0024).
 *
 * A group grant names `group:<base64 id>`, and a group message goes to the members' DEVICES, whose
 * ACIs no grant can spell out: they are what the group service answers for that group. So the
 * gate starts with the groups the permit names and nothing else, and `admit` widens it exactly
 * once per group, with the list that came back from `GET /v2/groups` for that group's own
 * presentation. Two things keep that from being a hole: `admit` refuses a group no permit names,
 * and only the group service's answer is ever passed to it — never an address from a caller.
 *
 * A permit that names no group admits nobody, which is what makes a 1:1 grant unable to reach a
 * group's members.
 */
export class GroupMembers {
  private readonly targets: readonly string[];
  private readonly admitted = new Set<string>();

  constructor(permitted: readonly string[]) {
    this.targets = permitted.filter((address) => address.startsWith(GROUP_TARGET));
  }

  /** True when the permit names at least one group — the only case a sealed send is reachable in. */
  get groups(): boolean {
    return this.targets.length > 0;
  }

  /** True when the permit names exactly this group. */
  permits(group: string): boolean {
    return this.targets.includes(group);
  }

  /** Widen the gate to the members the group service named for `group`. */
  admit(group: string, members: readonly string[]): void {
    if (!this.permits(group)) throw new SendViolation('a group no grant names');
    for (const aci of members) this.admitted.add(aci.toLowerCase());
  }

  /** Is this service id a member of a group the permit names? */
  has(serviceId: string): boolean {
    return this.admitted.has(serviceId.toLowerCase());
  }
}

/**
 * Why a request is refused for a sender permitted to write to `recipients`, or null when it may
 * go out. A service id no permit names is refused without naming it: the caller knows what it
 * asked for, and a refusal is not a place to put other people's ACIs.
 *
 * `members` is the group half: without it (a 1:1 sender) the sealed-sender certificate and the
 * group's members are unreachable, whatever the paths say.
 */
export function sendRefusal(
  request: ChatRequestLike,
  recipients: readonly string[],
  members?: GroupMembers,
): string | null {
  const verb = request.verb.toUpperCase();
  const permits = (id: string): boolean =>
    recipients.some((r) => r.toLowerCase() === id.toLowerCase()) || members?.has(id) === true;
  if (verb === 'GET') {
    if (UPLOAD_FORM.test(request.path)) return null;
    if (CERT_DELIVERY.test(request.path)) {
      return members?.groups === true ? null : 'a sealed-sender certificate, which only a group send uses';
    }
    const keys = PRE_KEYS.exec(request.path);
    if (keys) return permits(keys[1]) ? null : 'the pre-keys of someone no grant names';
  }
  if (verb === 'PUT') {
    const send = SEND.exec(request.path);
    if (send) return permits(send[1]) ? null : 'a message to someone no grant names';
  }
  return `${verb} ${request.path.split('?')[0]} is not part of sending a message`;
}

/**
 * Wrap a chat connection's `fetch` for ONE granted sender. `recipients` is copied, so a later
 * change to the permit cannot widen a handle that is already open; `members` is shared on purpose
 * — it is the group service's answer arriving during the send, and it can only ever grow to the
 * members of a group the permit already named.
 */
export function sendFetch(
  fetch: ChatFetch,
  recipients: readonly string[],
  members?: GroupMembers,
): ChatFetch {
  const permitted = [...recipients];
  return async (request) => {
    const reason = sendRefusal(request, permitted, members);
    if (reason) throw new SendViolation(reason);
    return fetch(request);
  };
}

// ── the multi-recipient gate ────────────────────────────────────────────

/**
 * One group message goes out as ONE sealed envelope for every member device, on an
 * UNAUTHENTICATED connection: that is what makes it unidentified, and the `Group-Send-Token`
 * header is the proof that replaces the credentials (ADR 0024).
 *
 * So this connection gets its own gate with exactly one request on it. It carries no credentials
 * at all, which is why it may not be the same connection as the send channel: a leak here would
 * be a request made as nobody, and there is nothing else it could be used for.
 */
const MULTI_RECIPIENT =
  /^\/v1\/messages\/multi_recipient\?ts=\d+&online=(?:true|false)&urgent=(?:true|false)&story=(?:true|false)$/;

/** Why a request on the multi-recipient connection is refused, or null when it may go out. */
export function multiRecipientRefusal(request: ChatRequestLike): string | null {
  const verb = request.verb.toUpperCase();
  if (verb === 'PUT' && MULTI_RECIPIENT.test(request.path)) return null;
  return `${verb} ${request.path.split('?')[0]} is not part of sending a group message`;
}

/** Wrap the unauthenticated connection so only the multi-recipient PUT leaves it. */
export function multiRecipientFetch(fetch: ChatFetch): ChatFetch {
  return async (request) => {
    const reason = multiRecipientRefusal(request);
    if (reason) throw new SendViolation(reason);
    return fetch(request);
  };
}

// ── the groups gate ─────────────────────────────────────────────────────

/**
 * Naming a group takes exactly two reads, each behind its own gate and nothing else (the decision
 * is `docs/design/signal-groups.md`):
 *
 * - `GET /v1/certificate/auth/group?…` on the authenticated chat connection: the day's group
 *   credentials, which only this account can ask for. `groupsFetch` wraps that connection.
 * - `GET /v2/groups` on `storage.signal.org`, authenticated by a presentation of that credential
 *   for ONE group's public parameters, so the server answers for a group the account belongs to
 *   and nobody else's. `storageRefusal` is checked before the request is made.
 *
 * Both are reads. Joining, changing or leaving a group, and a group's change log, stay unreachable.
 * A fetch gets its OWN chat connection, so the receive session still has no `fetch` at all.
 */

const GROUP_CREDENTIALS =
  /^\/v1\/certificate\/auth\/group\?redemptionStartSeconds=\d+&redemptionEndSeconds=\d+(?:&v101=true&zkcCredential=true)?$/;

/** Why a chat request is refused for the group-name gate, or null when it may go out. */
export function groupsRefusal(request: ChatRequestLike): string | null {
  const verb = request.verb.toUpperCase();
  if (verb === 'GET' && GROUP_CREDENTIALS.test(request.path)) return null;
  return `${verb} ${request.path.split('?')[0]} is not part of reading a group's name`;
}

export class GroupsViolation extends Error {
  constructor(reason: string) {
    super(`curlew refused to fetch a group: ${reason}`);
    this.name = 'GroupsViolation';
  }
}

/** Wrap a chat connection's `fetch` so only the group-credential read leaves it. */
export function groupsFetch(fetch: ChatFetch): ChatFetch {
  return async (request) => {
    const reason = groupsRefusal(request);
    if (reason) throw new GroupsViolation(reason);
    return fetch(request);
  };
}

/** The request the storage service is allowed to see: one `GET /v2/groups` to its own host. */
export interface StorageRequestLike {
  verb: string;
  host: string;
  path: string;
}

/** Why a storage request is refused, or null when it may go out. */
export function storageRefusal(request: StorageRequestLike, storageHost: string): string | null {
  const verb = request.verb.toUpperCase();
  if (request.host.toLowerCase() !== storageHost.toLowerCase())
    return 'a host that is not the storage service';
  if (verb === 'GET' && request.path === '/v2/groups') return null;
  return `${verb} ${request.path.split('?')[0]} is not part of reading a group's name`;
}
