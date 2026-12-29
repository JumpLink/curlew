/**
 * What ONE thread can do (ADR 0015): a conversation with one peer or room on one backend.
 *
 * `BackendCapabilities` is the upper bound (what the network can ever do); this layer narrows it
 * with what is known about the thread, such as the peer having sent `Chat-Version` over mail.
 * Pure: no `gi://`, no `node:*`, so the window, the CLI and MCP ask the same question.
 *
 * Actions on ONE existing message (reaction, edit, delete for everyone, read receipt) are never
 * redirected to another protocol: a thread that cannot do them simply does not offer them. Only
 * NEW content may go through the next protocol, and only when the person chose that.
 */

import type { BackendCapabilities } from './messenger.ts';

/** The features a thread can offer, in the words a window uses for an entry or control. */
export interface ThreadCapabilities {
  reactions: boolean;
  /** Edit one of the person's own messages. */
  edits: boolean;
  /** Delete one of the person's own messages for everyone. */
  deletes: boolean;
  replies: boolean;
  attachments: boolean;
  readReceipts: boolean;
  /** Send a recorded voice note as a voice message. */
  voiceNotes: boolean;
  /** A shared place is a location message here, not a link. Every network takes the link, so none is borrowed. */
  locations: boolean;
  /** A file goes out with a description. It belongs to the file, so no other network is offered for it. */
  descriptions: boolean;
}

export type ThreadFeature = keyof ThreadCapabilities;

export const THREAD_FEATURES: readonly ThreadFeature[] = [
  'reactions',
  'edits',
  'deletes',
  'replies',
  'attachments',
  'readReceipts',
  'voiceNotes',
  'locations',
  'descriptions',
];

/** Features that address one existing message in its own network: never redirected. */
export const PINNED_FEATURES: readonly ThreadFeature[] = ['reactions', 'edits', 'deletes', 'readReceipts'];

/**
 * Features that create something new (ADR 0028): they belong to the person, so one capable network of
 * the person is enough. A reply is not among them: it links to one message in its own network.
 */
export const NEW_CONTENT_FEATURES: readonly ThreadFeature[] = ['attachments', 'voiceNotes'];

/** What is known about a thread; every field beyond `backend` is optional and only narrows. */
export interface ThreadFacts {
  backend: string;
  /** Mail only: the peer sent `Chat-Version: 1.0`, so it speaks Delta Chat (ADR 0014). */
  emailChat?: boolean;
  /** The thread is the person's own note to self. */
  self?: boolean;
  /** Direct chat, group or channel; XMPP asks the peer only in a direct chat. */
  kind?: 'direct' | 'group' | 'broadcast';
  /**
   * XMPP only: the disco features the peer answered with, narrowed to the ones that matter here
   * (`XMPP_PEER_FEATURES`). Absent = not asked or no answer = unknown, and unknown offers nothing.
   */
  peerFeatures?: readonly string[];
}

/** XEP-0444 message reactions. */
export const XMPP_REACTIONS_NS = 'urn:xmpp:reactions:0';
/** XEP-0308 last message correction. */
export const XMPP_CORRECT_NS = 'urn:xmpp:message-correct:0';
/** XEP-0424 message retraction. */
export const XMPP_RETRACT_NS = 'urn:xmpp:message-retract:1';
/** The disco features the index keeps per direct XMPP chat. */
export const XMPP_PEER_FEATURES: readonly string[] = [XMPP_REACTIONS_NS, XMPP_CORRECT_NS, XMPP_RETRACT_NS];

/** A backend's own narrowing of its upper bound for one thread; absent means "the manifest". */
export type ThreadNarrowing = (facts: ThreadFacts, upper: ThreadCapabilities) => ThreadCapabilities;

/** The upper bound of a backend, in thread vocabulary: every manifest flag that maps to a feature. */
export function upperBoundOf(capabilities: BackendCapabilities): ThreadCapabilities {
  return {
    reactions: capabilities.reactions,
    edits: capabilities.editsOwn,
    deletes: capabilities.deletesOwn,
    replies: capabilities.replies,
    attachments: capabilities.attachments,
    readReceipts: capabilities.readReceipts,
    voiceNotes: capabilities.voiceNotes === true && capabilities.attachments,
    locations: capabilities.locations === true,
    descriptions: capabilities.descriptions === true && capabilities.attachments,
  };
}

/** Everything off. */
export const NO_THREAD_CAPABILITIES: ThreadCapabilities = Object.freeze({
  reactions: false,
  edits: false,
  deletes: false,
  replies: false,
  attachments: false,
  readReceipts: false,
  voiceNotes: false,
  locations: false,
  descriptions: false,
});

/**
 * Mail narrows by the peer: only mail from a Delta Chat peer carries chat features. Anything else
 * is an ordinary mail thread, which gets the reply by `In-Reply-To` and attachments of mail but
 * no emoji row, no edit, no delete for everyone and no read receipt.
 */
export const narrowMailThread: ThreadNarrowing = (facts, upper) =>
  facts.emailChat
    ? upper
    : {
        ...upper,
        reactions: false,
        edits: false,
        deletes: false,
        readReceipts: false,
        voiceNotes: false,
        // A plain mail reply is `In-Reply-To`, not a chat reply: it stays in the mail composer.
        replies: false,
      };

/**
 * XMPP narrows by the peer in a direct chat: a reaction, a correction or a retraction is a stanza
 * the other client must understand, or it shows a stray message. Each is offered only when the
 * peer advertised its XEP; no answer is no offer. Rooms keep the manifest.
 */
export const narrowXmppThread: ThreadNarrowing = (facts, upper) => {
  if (facts.kind !== 'direct') return upper;
  const has = (ns: string): boolean => facts.peerFeatures?.includes(ns) === true;
  return {
    ...upper,
    reactions: has(XMPP_REACTIONS_NS),
    edits: has(XMPP_CORRECT_NS),
    deletes: has(XMPP_RETRACT_NS),
  };
};

const NARROWINGS: Readonly<Record<string, ThreadNarrowing>> = { mail: narrowMailThread, xmpp: narrowXmppThread };

/**
 * What the thread can do: the backend's upper bound, narrowed by what is known about the thread.
 * A narrowing can only turn features off; it never exceeds the manifest.
 */
export function threadCapabilitiesOf(
  capabilities: BackendCapabilities,
  facts: ThreadFacts,
  narrowing: ThreadNarrowing | undefined = NARROWINGS[facts.backend],
): ThreadCapabilities {
  const upper = upperBoundOf(capabilities);
  if (!narrowing) return upper;
  const narrowed = narrowing(facts, upper);
  const result = { ...upper };
  for (const feature of THREAD_FEATURES) result[feature] = upper[feature] && narrowed[feature];
  return result;
}

/**
 * What the PERSON can do (ADR 0028): the open thread's own capabilities, with each new-content
 * feature switched on when any reachable thread of the person has it. The caller passes only the
 * reachable threads (a known target, not pinned away), so an unknown peer offers nothing. Features
 * that address an existing message keep the thread's own answer and are never borrowed.
 */
export function personCapabilitiesOf(
  current: ThreadCapabilities,
  reachable: readonly ThreadCapabilities[],
): ThreadCapabilities {
  const result = { ...current };
  for (const feature of NEW_CONTENT_FEATURES) {
    result[feature] = current[feature] || reachable.some((thread) => thread[feature]);
  }
  return result;
}

/** The thread offers `feature`; the one question a window or an agent asks before showing it. */
export function threadCan(
  capabilities: BackendCapabilities,
  facts: ThreadFacts,
  feature: ThreadFeature,
): boolean {
  return threadCapabilitiesOf(capabilities, facts)[feature];
}

/**
 * Whether the network carries a mute / a favourite for ONE thread (ADR 0020 §9). Not part of
 * `ThreadCapabilities`: the action is always offered because the local form always exists; this
 * only decides the label ("muted everywhere" vs "muted in curlew") and whether a write is tried.
 */
export interface ChatFlagSupport {
  mutes: boolean;
  pins: boolean;
}

export function chatFlagSupportOf(capabilities: BackendCapabilities, facts: ThreadFacts): ChatFlagSupport {
  let mutes = capabilities.mutes === true;
  const pins = capabilities.pins === true;
  // The person's own notes are no chat a network can notify about.
  if (facts.self) mutes = false;
  return { mutes, pins };
}
