/**
 * `curlew send` / `send_message` — one message from an enabled account, whatever its backend.
 *
 * Two entries, one send (ADR 0008: grants restrict agents, not the person):
 *
 *   - `sendAsAgent` is what the AGENT frontends — the CLI and MCP — call. It settles access
 *     (ADR 0009: a rule, the person's own address, or a prompt through the daemon) before it
 *     reaches `sendMessage`, so the CLI is no back door for an agent with a shell. A refusal comes
 *     before anything opens a connection;
 *   - `sendMessage` checks no grant. It is the person's path: the daemon's bus send service and
 *     later the UI send from every enabled account. The account names the backend one way only —
 *     it is resolved through the registry.
 *
 * A backend's send path exists only on a handle opened with a permit (`SendBackend.openSender`,
 * the `GrantedXmppSession` / Signal `guardedFetch` pattern); the permit lists the address this
 * send is for and the handle checks it again.
 *
 * An XMPP image goes out as its OWN stanza after the text (XEP-0066 practice: a client renders
 * the file inline only when the body is exactly the URL, so a caption cannot share the stanza).
 * Text and image are therefore two stanzas, two origin-ids, two write-log lines and two index
 * rows. A backend without `sendImage` refuses an image rather than sending a bare URL.
 *
 * A backend whose send writes the same protocol state its receive path writes — Signal's
 * double-ratchet session, WhatsApp's one-connection-per-device, `manifest.sendSharesReceiveState`
 * — is serialised against the daemon here. Two writers would leave the session somewhere neither
 * side can decrypt from, and no amount of retrying fixes that, so there is never a second one:
 *
 *   - the daemon is holding the account → the send is handed TO it over the session bus
 *     (`daemon-bus.ts`) and runs on the connection and state that are already up. The daemon
 *     checks no grant; this process still writes the log line and indexes the echo, so both
 *     happen exactly once whichever path carried the message;
 *   - no daemon, or a daemon that is not holding this account → the direct path below, which takes
 *     the receive lease for the length of the send (`holdReceiveLease`);
 *   - a daemon that holds the account and cannot be reached → still refused, because the lease it
 *     holds cannot be taken.
 *
 * An agent's access is settled in `sendAsAgent`, once, in this process, before anything is handed
 * over — the routing decides which connection sends, never whether an agent may.
 *
 * Order matters: send, then the write log, then index the outgoing message. Once the server has
 * the message it is sent, whatever happens next: the log line records that, and a failing log is
 * a failed call. Indexing is best effort — a busy or broken index must not report a delivered
 * message as failed, or a caller that retries sends it twice. The daemon's catch-up (carbons,
 * MAM) stores the message later anyway.
 */

import {
  chatConversationId,
  configPath,
  indexDbPath,
  openIndexDb,
  participantIdsOfTarget,
  recordSentChatMessage,
  releaseReceiveLease,
  takeReceiveLease,
} from '@curlew/store';
import type { LeaseTake, SentChatRecord } from '@curlew/store';
import type {
  BackendAccount,
  ChatAttachment,
  MessageBackend,
  MessageSender,
  SentMessage,
  SendPermit,
} from '@curlew/protocol';
import { isSendBackend } from '@curlew/protocol';
import { isOmemoSendRefusedError, MESSAGES, validateImageUrl } from '@curlew/xmpp';
import { builtinRegistry } from '../backends/builtin.ts';
import { backendContext } from '../backends/context.ts';
import { hiddenAccountIds } from '../visibility.ts';
import { deltaChatAccountIds, loadConfig, type CurlewConfig } from '../config.ts';
import { demoActive } from '../demo/active.ts';
import { type AllowReason, previewOf, requireAccess } from '../access.ts';
import { type AgentAccess, agentGate } from './access.ts';
import type { Capability, Grant } from '../grants.ts';
import { DAEMON_WIRE_VERSION, type DaemonSendRequest } from '../lib/daemon-bus.ts';
import { type DaemonSendClient, gioDaemonSendClient } from '../lib/daemon-send-client.ts';
import { MAX_CHUNK_CHARS, renderForXmpp, type MessageFormat } from '../markdown.ts';
import { pinFor } from './people.ts';
import { appendWriteLog, type WriteFrontend } from '../write-log.ts';
import { openIndex } from './index-sync.ts';
import { requireEncryptionFor } from './omemo.ts';
import { sendQueued, systemOutboxDeps } from './outbox.ts';
import { _, fmt, type ReplyTarget } from '@curlew/protocol';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';

/** The chat send capability, still the one the daemon follows accounts under. */
export const SEND_CAPABILITY = 'xmpp.send';

export interface SendParams {
  accountId: string;
  /** The address exactly as the grant spells it. */
  to: string;
  /** The message text. At least one of `text` and `imageUrl` is required. */
  text?: string;
  /** An https URL sent as its own message (body = URL + XEP-0066 `jabber:x:oob`), shown inline by clients. */
  imageUrl?: string;
  /** Mail only: the subject line. A backend whose manifest has no `subject` refuses it. */
  subject?: string;
  /** Absolute paths of files to send. A backend that cannot attach refuses them. */
  attachments?: string[];
  /**
   * What the files show, by their path in `attachments`. A backend that cannot pass it on refuses it.
   * The person's own send only: the prompt an agent's send raises does not show these words.
   */
  descriptions?: Readonly<Record<string, string>>;
  /** Mail from the chat UI: Delta Chat's marker and an optional RFC 5322 parent. */
  emailChat?: boolean;
  /** Mail from the chat UI: the one attachment is a voice note (length in ms) or a sticker. */
  voiceMessage?: boolean;
  durationMs?: number;
  sticker?: boolean;
  /** With `emailChat`: ask the peer to confirm reading (`Chat-Disposition-Notification-To`). */
  readReceipt?: boolean;
  inReplyTo?: string;
  references?: string[];
  /** Chat: the message this one answers. A backend whose sender cannot reply refuses it. */
  replyTo?: ReplyTarget;
  /** `plain` (default) sends `text` as is; `markdown` renders it per chat protocol and splits long texts. */
  format?: MessageFormat;
  /**
   * The caller's own name for this send (ADR 0021 §2): what the window matches its pending bubble
   * by, and — on a backend whose sender claims `clientIds` — the id the message goes out under, so
   * a retry after a lost acknowledgement is the same message rather than a second one. Minted here
   * when the caller has no use for it.
   */
  clientId?: string;
  /**
   * The person's own send, on a backend with an outbox (SMS): a try the modem did not take is
   * retried on a ladder and the call settles when the text is sent or given up. Off for an agent
   * (one try; the caller sees the failure) and for the single attempts the outbox itself makes.
   */
  queue?: boolean;
  frontend: WriteFrontend;
  /** Agent path only: which session asks and where the prompt goes. Defaults to this process's. */
  agent?: Pick<AgentAccess, 'session' | 'port'>;
  /** Set by `sendAsAgent` once access is settled: the write log records it. */
  accessReason?: AllowReason;
  dbPath?: string;
  configPath?: string;
  /** Where the write log goes; injected by tests. */
  writeLogPath?: string;
  /** Injected by tests: the backend that opens the granted sender. */
  backend?: MessageBackend;
  /**
   * Injected by tests: how a send reaches a running daemon. The default talks to the session bus,
   * which the test suite deliberately has none of.
   */
  daemon?: DaemonSendClient;
}

export interface SendResult {
  /** The backend that sent it, as its manifest names it. */
  backend: string;
  /** The grant target: `<account>/<address>`. */
  target: string;
  /** The conversation to watch for a reply; absent for mail, whose sent copy is filed in the Sent mailbox and indexed by the next sync. */
  conversationId?: string;
  /** The indexed row, or null when the message went out but could not be indexed (see `indexError`). */
  messageId?: string | null;
  /** Why indexing failed; the message was delivered regardless. */
  indexError?: string;
  /** The chat's remote id, for a chat backend. */
  chatJid?: string;
  /** The first message's id — what the write log recorded. */
  originId: string;
  /** The image message's id when text AND image were sent. */
  imageOriginId?: string;
  /** Local clock, ISO 8601: pass it as `since` when waiting for the reply. */
  sentAt: string;
  /** Markdown only: how many messages went out (text parts and images). */
  parts?: number;
  /** Markdown only: every message's origin-id, in order. */
  originIds?: string[];
  /** Mail: what was attached, file name and byte size. */
  attachments?: { filename: string; size: number }[];
  /** The message went out, but something around it did not — the backend's one sentence for it. */
  sendWarning?: string;
  /**
   * The name this send was made under (ADR 0021 §2) — the caller's own when it passed one, the
   * minted one otherwise. Always set, so a caller showing a pending message can match the answer
   * to it without having kept its own id.
   */
  clientId: string;
}

/**
 * The receive lease, held across a send whose backend shares its protocol state with the receive
 * path (`manifest.sendSharesReceiveState`).
 *
 * Signal is that backend: the double-ratchet session lives in one file with no lock, and the
 * daemon loads it whole. Two writers would leave the session somewhere neither the sender nor the
 * recipient can decrypt from, and no amount of retrying fixes a broken ratchet — so a send takes
 * the same lease the receive path takes (ADR 0002 §4).
 *
 * Reaching this with the lease held by someone else means the send could not be handed over to
 * them either: a daemon that answers the session bus takes the send itself and this is never
 * reached (see the module comment). So the refusal says what is actually left to do.
 *
 * It is taken here and not in the backend because the lease lives in the index, which a backend
 * does not reach: `@curlew/store` must never import a backend, and a backend never opens the index.
 */
export function holdReceiveLease(dbPath: string, backend: string, accountId: string): { release(): void } {
  const holder = `send-${process.pid}`;
  const db = openIndex(dbPath);
  let take: LeaseTake;
  try {
    take = takeReceiveLease(db, backend, accountId, holder, new Date());
  } catch (error) {
    db.close();
    throw new Error(
      fmt(
        _(
          'the message index is busy, so curlew cannot tell whether {account} is in use elsewhere — nothing was sent; try again in a moment',
        ),
        { account: accountId },
      ),
      { cause: error },
    );
  }
  if (!take.acquired) {
    db.close();
    throw new Error(
      take.holder === null
        ? fmt(
            _(
              'the message index is busy, so curlew cannot tell whether {account} is in use elsewhere — nothing was sent; try again in a moment',
            ),
            { account: accountId },
          )
        : fmt(
            _(
              '{account} is being received by {holder} right now, {backend} cannot send and receive at the same time, and that process did not take the send over — nothing was sent; stop it (`curlew daemon stop`) and send again, or send from your phone',
            ),
            { account: accountId, holder: take.holder, backend },
          ),
    );
  }
  return {
    release: () => {
      try {
        releaseReceiveLease(db, backend, accountId, holder);
      } catch {
        // The message is out: a lease that could not be dropped expires on its own, and failing
        // the call here would get the message sent twice on a retry.
      } finally {
        db.close();
      }
    },
  };
}

/** The grant target of a `*.send` pair. */
export function sendTarget(accountId: string, to: string): string {
  return `${accountId}/${to}`;
}

/** The addresses the grants allow for one account — what the sender's permit lists. */
export function permitFor(
  grants: readonly Grant[],
  accountId: string,
  capability: Capability = SEND_CAPABILITY,
): SendPermit {
  const prefix = `${accountId}/`;
  return {
    account: accountId,
    addresses: grants
      .filter((g) => g.capability === capability && g.target.startsWith(prefix))
      .map((g) => g.target.slice(prefix.length)),
  };
}

/**
 * The enabled send-capable backend that has this account, or the one a test injected. The person's
 * path (ADR 0008): no grant names the backend, so every enabled backend is asked. A backend whose
 * accounts cannot be listed (not set up, no keyring) is skipped, not fatal.
 */
export async function findAccountBackend(
  config: CurlewConfig,
  accountId: string,
  injected?: MessageBackend,
): Promise<{ backend: MessageBackend; account: BackendAccount } | null> {
  const registry = builtinRegistry();
  const candidates = injected
    ? [injected]
    : registry
        .enabled(config)
        .map((plugin) => plugin.manifest.name)
        .map((name) => {
          try {
            return registry.create(config, name, backendContext(name, config));
          } catch {
            return null;
          }
        })
        .filter((b): b is MessageBackend => b !== null && isSendBackend(b));
  for (const backend of candidates) {
    try {
      const account = (await backend.listAccounts()).find((a) => a.id === accountId);
      if (account) return { backend, account };
    } catch {
      // Another backend may still have it.
    }
  }
  return null;
}

/** A paused account sends nothing: say so, instead of a bare "no account". */
export function refuseIfPaused(config: CurlewConfig, accountId: string): void {
  if (hiddenAccountIds(config).includes(accountId)) {
    throw new Error(
      fmt(_('account {account} is paused — switch it on in Accounts to send from it'), {
        account: accountId,
      }),
    );
  }
}

/** One message that went out, and the body it carried — what the write log and the index need. */
export interface SendStep {
  sent: SentMessage;
  body: string;
}

/** What a send asks for, once the account, the backend and the grant are settled. */
export interface SendRequest {
  to: string;
  text?: string;
  imageUrl?: string;
  subject?: string;
  attachments?: string[];
  descriptions?: Readonly<Record<string, string>>;
  emailChat?: boolean;
  voiceMessage?: boolean;
  durationMs?: number;
  sticker?: boolean;
  /** With `emailChat`: ask the peer to confirm reading (`Chat-Disposition-Notification-To`). */
  readReceipt?: boolean;
  inReplyTo?: string;
  references?: string[];
  replyTo?: ReplyTarget;
  format?: MessageFormat;
  /** The caller's own name for this send (ADR 0021 §2); a sender without `clientIds` ignores it. */
  clientId?: string;
}

export interface SendOutcome {
  steps: SendStep[];
  /** Whether the text was rendered as Markdown — which decides `parts` and `originIds`. */
  markdown: boolean;
}

/**
 * Put one request on the wire through an open handle: plan the messages, send them in order, and
 * answer with what went out.
 *
 * This is the ONE send plan, and that is the point of it being its own function: the direct path
 * below and the daemon's `Send` both call it, so "a Markdown text becomes these chunks and these
 * images, in this order" exists once. A second copy in the daemon would be a second answer to the
 * question of what the user asked for.
 *
 * It neither logs nor indexes nor closes the handle: whoever asked for the send owns all three.
 * Over the bus that is deliberate — the daemon sends, the caller records — so a message is
 * written down exactly once no matter which process reached the network.
 */
export async function sendThrough(
  sender: MessageSender,
  request: SendRequest,
  backendName: string,
): Promise<SendOutcome> {
  // A plain-text transport still gets the text — as written; only a chat sender renders Markdown.
  const markdown = request.format === 'markdown' && sender.features.markdown;
  const text = request.text !== undefined && request.text.trim().length > 0 ? request.text : undefined;
  const steps: SendStep[] = [];
  try {
    const plan: Array<{ kind: 'text' | 'image'; value: string }> = [];
    if (markdown && text !== undefined) {
      for (const seg of renderForXmpp(text, undefined, MAX_CHUNK_CHARS))
        plan.push(
          seg.kind === 'text' ? { kind: 'text', value: seg.text } : { kind: 'image', value: seg.url },
        );
    } else if (text !== undefined) {
      plan.push({ kind: 'text', value: text });
    }
    if (request.imageUrl !== undefined) {
      if (sender.sendImage === undefined) {
        throw new Error(
          fmt(_('{backend} cannot send an image — give text and leave image_url out'), {
            backend: backendName,
          }),
        );
      }
      plan.push({ kind: 'image', value: request.imageUrl });
    }
    const attachments = request.attachments ?? [];
    // Files without a text are a message of their own: the sender gets an empty text with them.
    if (plan.length === 0 && attachments.length > 0) plan.push({ kind: 'text', value: '' });
    if (plan.length === 0) throw new Error(_('nothing to send: the text is empty after rendering'));
    for (const step of plan) if (step.kind === 'image') step.value = validateImageUrl(step.value);
    if (attachments.length > 0 && !sender.features.attachments) {
      throw new Error(fmt(_('{backend} cannot send attachments'), { backend: backendName }));
    }
    const descriptions = request.descriptions ?? {};
    if (Object.keys(descriptions).length > 0 && sender.features.descriptions !== true) {
      throw new Error(fmt(_('{backend} cannot send a description of a file'), { backend: backendName }));
    }

    if (request.replyTo !== undefined && !sender.features.replies) {
      throw new Error(fmt(_('{backend} cannot send a reply'), { backend: backendName }));
    }

    // The files and the reply link travel with the FIRST text only: a long text split in parts must
    // not send them twice.
    const firstText = plan.findIndex((step) => step.kind === 'text');
    for (const [index, step] of plan.entries())
      steps.push({
        sent:
          step.kind === 'text'
            ? await sender.send({
                to: request.to,
                text: step.value,
                ...(request.subject === undefined ? {} : { subject: request.subject }),
                ...(request.emailChat ? { emailChat: true } : {}),
                ...(request.voiceMessage && index === firstText ? { voiceMessage: true } : {}),
                ...(request.durationMs !== undefined && index === firstText
                  ? { durationMs: request.durationMs }
                  : {}),
                ...(request.sticker && index === firstText ? { sticker: true } : {}),
                ...(request.readReceipt ? { readReceipt: true } : {}),
                ...(request.inReplyTo ? { inReplyTo: request.inReplyTo } : {}),
                ...(request.references ? { references: request.references } : {}),
                ...(request.replyTo === undefined || index !== firstText ? {} : { replyTo: request.replyTo }),
                // Like the files and the reply link: the caller named ONE message, which is the
                // first text. A split long text must not put the same origin-id on every chunk.
                ...(request.clientId === undefined || index !== firstText
                  ? {}
                  : { clientId: request.clientId }),
                ...(attachments.length === 0 || index !== firstText
                  ? {}
                  : {
                      attachments: attachments.map((path) => ({
                        path,
                        ...(descriptions[path] === undefined ? {} : { description: descriptions[path] }),
                      })),
                    }),
              })
            : await sender.sendImage!(request.to, step.value),
        // What the local echo shows: with no text, the names of the files.
        body: step.value === '' ? attachments.map((path) => basename(path)).join(', ') : step.value,
      });
  } catch (error) {
    // The typed refusal carries a reason, not a sentence. Turned into one here, where the
    // address is known, so the person reads what to do rather than an enum.
    if (isOmemoSendRefusedError(error)) throw new Error(MESSAGES.omemoRefused[error.reason](request.to));
    throw error;
  }
  return { steps, markdown };
}

/**
 * Hand the send to the daemon that is holding this account, or answer null when none is.
 *
 * Null covers every case the direct path should take over: no daemon on the bus, no session bus at
 * all, and a daemon that is running but does not have this account (`not-followed`). A refusal or
 * a failure from the daemon is NOT null — it is the answer, and it is raised here as the sentence
 * the daemon put in it.
 */
export async function routeThroughDaemon(
  client: DaemonSendClient,
  request: DaemonSendRequest,
): Promise<SendOutcome | null> {
  const reply = await client.send(request);
  if (reply === null) return null;
  switch (reply.kind) {
    case 'sent':
      return { markdown: reply.markdown, steps: reply.steps };
    case 'not-followed':
      return null;
    case 'refused':
    case 'failed':
      throw new Error(reply.message);
  }
}

/** Positive knowledge only: a missing method or a failing lookup is "not self". */
export async function isSelf(backend: unknown, accountId: string, to: string): Promise<boolean> {
  const ask = (backend as { isSelfAddress?: (account: string, to: string) => Promise<boolean> })
    .isSelfAddress;
  if (typeof ask !== 'function') return false;
  try {
    return (await ask.call(backend, accountId, to)) === true;
  } catch {
    return false;
  }
}

/**
 * Send as an agent: the CLI and MCP entry (ADR 0008, ADR 0009). Access is settled FIRST — before
 * the core is reached, before the daemon is asked to send — by `requireAccess`: the person's own
 * address is always allowed, a rule allows or denies, and an `ask` is put to the person through the
 * daemon's prompt. A refusal costs no connection.
 *
 * Which addresses are the person's own is the backend's knowledge (`SendBackend.isSelfAddress`:
 * Signal's ACI, WhatsApp's JID and LID, a mail address in any case…); a backend that cannot tell,
 * or that errors, answers "not self" and the policy decides. The old `<backend>.send` grant check
 * is gone with this: a grant is a migrated rule now (`parseAgentAccess`), so the policy already
 * says what the grant said.
 */
export async function sendAsAgent(params: SendParams): Promise<SendResult> {
  const config = loadConfig(params.configPath ?? configPath());
  refuseIfPaused(config, params.accountId);
  const found = await findAccountBackend(config, params.accountId, params.backend);
  if (found === null) {
    throw new Error(
      fmt(_('no account {account} — `curlew accounts list` shows them'), { account: params.accountId }),
    );
  }
  await refuseOutsidePin(config, found.backend.manifest.name, params);
  // An attachment is a path on the person's disk that an agent names (ADR 0010 §4): for mail and
  // chats alike it is put to the person whatever the rules say, unless the person switched
  // `agentAccess.sendFilesUnasked` on.
  const confirmFiles = (params.attachments ?? []).length > 0 && config.agentAccess.sendFilesUnasked !== true;
  const gate = agentGate(config, { frontend: params.frontend === 'mcp' ? 'mcp' : 'cli', ...params.agent });
  const accessReason = await requireAccess(gate, {
    account: params.accountId,
    contact: params.to,
    kind: 'write',
    writesTo: chatConversationId(found.backend.manifest.name, params.accountId, params.to),
    self: await isSelf(found.backend, found.account.id, params.to),
    preview: previewOf(params.text ?? params.imageUrl),
    ...(confirmFiles ? { confirmFiles } : {}),
    ...(params.attachments === undefined || params.attachments.length === 0
      ? {}
      : { attachments: params.attachments.map((p) => basename(p)) }),
  });
  return sendMessage({ ...params, backend: found.backend, accessReason });
}

/**
 * A person pinned to one protocol is reachable by an agent through that protocol only. The target
 * is resolved through the index; one it does not know counts as unpinned (see docs/design/contacts.md).
 */
export async function refuseOutsidePin(
  config: CurlewConfig,
  backend: string,
  params: Pick<SendParams, 'accountId' | 'to' | 'dbPath'>,
): Promise<void> {
  if (Object.keys(config.pins).length === 0) return;
  const dbPath = params.dbPath ?? indexDbPath();
  if (!existsSync(dbPath)) return;
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  let pin: string | null;
  try {
    pin = pinFor(
      config.mergedPeople,
      config.pins,
      participantIdsOfTarget(db, backend, params.accountId, params.to),
    );
  } finally {
    db.close();
  }
  if (pin !== null && pin !== backend) {
    throw new Error(
      fmt(_('this person is pinned to {pinned}: a message through {backend} is refused'), {
        pinned: pin,
        backend,
      }),
    );
  }
}

/** Send from an enabled account on the person's behalf: no grant is checked (ADR 0008). */
export async function sendMessage(params: SendParams): Promise<SendResult> {
  if (demoActive()) throw new Error(_('Demo mode: nothing is sent.'));
  const config = loadConfig(params.configPath ?? configPath());
  refuseIfPaused(config, params.accountId);
  const found = await findAccountBackend(config, params.accountId, params.backend);
  if (found === null) {
    throw new Error(
      fmt(_('no account {account} — `curlew accounts list` shows them'), { account: params.accountId }),
    );
  }
  const backend = found.backend;
  const account = found.account;
  const capability = `${backend.manifest.name}.send` as Capability;
  if (!isSendBackend(backend))
    throw new Error(fmt(_('{backend} cannot send'), { backend: backend.manifest.name }));

  // Each try below runs this function again with `queue` off, so the paused check, the account
  // lookup and the sender's permit check are made afresh every time: a retry never reaches an
  // address the person has since stopped being allowed to send to.
  if (params.queue === true && backend.manifest.name === 'sms') {
    return sendQueued(systemOutboxDeps(params, sendMessage), {
      accountId: params.accountId,
      to: params.to,
      frontend: params.frontend,
      clientId: params.clientId ?? randomUUID(),
      ...(params.text === undefined ? {} : { text: params.text }),
      ...(params.format === undefined ? {} : { format: params.format }),
    });
  }

  if (params.emailChat && !deltaChatAccountIds(config).includes(params.accountId)) {
    throw new Error(
      fmt(
        _(
          'account {account} is not opted into Delta Chat — switch on "Use for Delta Chat" on its page in Accounts (or set mailAccounts.{account}.deltaChat to true in the config) to send an email chat message',
        ),
        { account: params.accountId },
      ),
    );
  }

  const text = params.text !== undefined && params.text.trim().length > 0 ? params.text : undefined;
  if (text === undefined && params.imageUrl === undefined && (params.attachments ?? []).length === 0)
    throw new Error(_('nothing to send: give text, an image URL or an attachment'));
  if (params.subject !== undefined && !backend.manifest.capabilities.subject) {
    throw new Error(fmt(_('{backend} messages carry no subject'), { backend: backend.manifest.name }));
  }
  if ((params.emailChat || params.inReplyTo || params.references) && !backend.manifest.capabilities.subject) {
    throw new Error(fmt(_('{backend} cannot send email chat headers'), { backend: backend.manifest.name }));
  }
  const attachments = params.attachments ?? [];
  if (attachments.length > 0) {
    if (!backend.manifest.capabilities.attachments) {
      throw new Error(fmt(_('{backend} cannot send attachments'), { backend: backend.manifest.name }));
    }
  }
  const descriptions = params.descriptions ?? {};
  // Checked here as well: the request to a daemon (`DaemonSendRequest`) has no field for them.
  if (Object.keys(descriptions).length > 0 && backend.manifest.capabilities.descriptions !== true) {
    throw new Error(
      fmt(_('{backend} cannot send a description of a file'), { backend: backend.manifest.name }),
    );
  }
  // Validated before anything is sent, so a bad URL cannot leave the text half-delivered.
  const imageUrl = params.imageUrl === undefined ? undefined : validateImageUrl(params.imageUrl);

  const permit: SendPermit = { account: params.accountId, addresses: [params.to] };
  const dbPath = params.dbPath ?? indexDbPath();
  // Every send has a name, whether or not the caller asked for one (ADR 0021 §2): the daemon
  // route requires it, and a CLI send that never looks at it costs one UUID.
  const clientId = params.clientId ?? randomUUID();
  const request: SendRequest = {
    to: params.to,
    clientId,
    ...(text === undefined ? {} : { text }),
    ...(imageUrl === undefined ? {} : { imageUrl }),
    ...(params.subject === undefined ? {} : { subject: params.subject }),
    ...(params.emailChat ? { emailChat: true } : {}),
    ...(params.emailChat && params.voiceMessage ? { voiceMessage: true } : {}),
    ...(params.emailChat && params.voiceMessage && params.durationMs !== undefined
      ? { durationMs: params.durationMs }
      : {}),
    ...(params.emailChat && params.sticker ? { sticker: true } : {}),
    ...(params.readReceipt ? { readReceipt: true } : {}),
    ...(params.inReplyTo ? { inReplyTo: params.inReplyTo } : {}),
    ...(params.references ? { references: params.references } : {}),
    ...(params.replyTo === undefined ? {} : { replyTo: params.replyTo }),
    ...(attachments.length === 0 ? {} : { attachments }),
    ...(Object.keys(descriptions).length === 0 ? {} : { descriptions }),
    ...(params.format === undefined ? {} : { format: params.format }),
  };

  // A backend that shares its state with the receive path asks the daemon FIRST: if one is
  // holding this account, only it can send, and the lease below would refuse (see the module
  // comment). An agent's grant is already checked by now (`sendAsAgent`).
  const routed = backend.manifest.sendSharesReceiveState
    ? await routeThroughDaemon(params.daemon ?? gioDaemonSendClient(), {
        v: DAEMON_WIRE_VERSION,
        backend: backend.manifest.name,
        account: params.accountId,
        capability,
        ...request,
      })
    : null;

  let outcome: SendOutcome;
  if (routed !== null) {
    outcome = routed;
  } else {
    // Today's path: take the lease, open a handle of our own, send, close, release. Before the
    // handle exists, so a refusal costs no connection (see `holdReceiveLease`).
    const lease = backend.manifest.sendSharesReceiveState
      ? holdReceiveLease(dbPath, backend.manifest.name, params.accountId)
      : null;
    let sender: MessageSender;
    try {
      sender = await backend.openSender(params.accountId, permit, {
        decrypt: true,
        requireEncryption: requireEncryptionFor(config, params.accountId, permit.addresses),
      });
    } catch (error) {
      lease?.release();
      throw error;
    }
    // Everything the open handle is needed for, so the one `finally` closes it and gives the lease
    // back — a refusal in the plan used to leave both to the garbage collector.
    try {
      outcome = await sendThrough(sender, request, backend.manifest.name);
    } finally {
      await sender.close().catch(() => {});
      lease?.release();
    }
  }
  const sends = outcome.steps;
  const markdown = outcome.markdown;

  const recorded = sends.map(({ sent, body }) => {
    appendWriteLog(
      {
        capability,
        target: sendTarget(params.accountId, params.to),
        frontend: params.frontend,
        id: sent.id,
        ...(params.accessReason === undefined ? {} : { reason: params.accessReason }),
        ...(sent.attachments === undefined || sent.attachments.length === 0
          ? {}
          : { attachments: sent.attachments }),
      },
      { path: params.writeLogPath },
    );
    return sent.chatRemoteId === undefined
      ? {}
      : recordDelivered(
          dbPath,
          account,
          {
            chatJid: sent.chatRemoteId,
            originId: sent.id,
            text: body,
            sentAt: sent.sentAt,
            ...(sent.echoAttachments === undefined ? {} : { attachments: sent.echoAttachments }),
          },
          backend.manifest.name,
        );
  });
  const first = sends[0];
  // Each part carries its own; the same gap reported twice is one sentence, not two.
  const warnings = [...new Set(sends.map((x) => x.sent.warning).filter((w) => w !== undefined))];
  return {
    backend: backend.manifest.name,
    target: sendTarget(params.accountId, params.to),
    ...recorded[0],
    ...(first.sent.chatRemoteId === undefined ? {} : { chatJid: first.sent.chatRemoteId }),
    originId: first.sent.id,
    ...(!markdown && sends.length > 1 ? { imageOriginId: sends[1].sent.id } : {}),
    ...(markdown ? { parts: sends.length, originIds: sends.map((x) => x.sent.id) } : {}),
    sentAt: first.sent.sentAt,
    ...(first.sent.attachments === undefined || first.sent.attachments.length === 0
      ? {}
      : { attachments: first.sent.attachments }),
    ...(warnings.length === 0 ? {} : { sendWarning: warnings.join(' ') }),
    clientId,
  };
}

/** Index a delivered message. Never throws: the message is out, so a failure here is only reported. */
export function recordDelivered(
  dbPath: string,
  account: SentChatRecord['account'],
  sent: { chatJid: string; originId: string; text: string; sentAt: string; attachments?: ChatAttachment[] },
  backend = 'xmpp',
): { conversationId: string; messageId: string | null; indexError?: string } {
  try {
    const db = openIndex(dbPath);
    try {
      return recordSentChatMessage(db, {
        backend,
        account,
        chatRemoteId: sent.chatJid,
        clientId: sent.originId,
        text: sent.text,
        sentAt: sent.sentAt,
        ...(sent.attachments === undefined ? {} : { attachments: sent.attachments }),
      });
    } finally {
      db.close();
    }
  } catch (error) {
    return {
      conversationId: chatConversationId(backend, account.id, sent.chatJid),
      messageId: null,
      indexError: error instanceof Error ? error.message : String(error),
    };
  }
}
