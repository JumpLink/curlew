/**
 * Enforcing agent access (ADR 0009, step 2): what an AGENT frontend does with the policy.
 *
 * `agent-access.ts` decides; this file acts on the decision. An agent path — the MCP tools and the
 * CLI commands ADR 0008 names as agent frontends — calls `requireAccess` before it writes or
 * reads a message body, and `filterByAccess` over a search that spans contacts. The person's own
 * CLI and GTK use never come here.
 *
 *   - `allow` goes on. `deny` refuses with the config key to edit and an example rule.
 *   - `ask` goes to the daemon's prompt (`AccessPort`). No daemon, no notification server, no
 *     answer in two minutes, a dismissed notification and Deny are all a refusal that says which.
 *
 * Pure: the policy and the port are injected, so every branch is tested without a bus. The
 * daemon's side of the prompt is `access-broker.ts`; the Gio port is `lib/daemon-access-client.ts`.
 */

import { _, _n, fmt } from '@curlew/protocol';
import {
  type AgentAccessPolicy,
  conversationReadMode,
  type Kind,
  memberReadDenied,
  type PolicyRule,
  resolve,
} from './agent-access.ts';
import type { CurlewConfig } from './config.ts';
import { sanitizeName } from './lib/contact-name.ts';

/** How long the daemon waits for the person before the request is refused. */
export const ACCESS_PROMPT_TIMEOUT_MS = 120_000;

/** The frontends that are agents. The person's CLI use and the GTK app are not on this list. */
export type AgentFrontend = 'cli' | 'mcp';

/** Why an agent may go on. `self` and `rule`/`migrated` come from the policy, the rest from an answer. */
export type AllowReason = 'self' | 'rule' | 'migrated' | 'once' | 'session' | 'temporary';

/** Why the daemon said no. `policy` is a `deny` rule or an `ask` that no prompt may answer (probe). */
export type RefuseReason = 'policy' | 'denied' | 'denied-before' | 'timeout' | 'dismissed' | 'unavailable';

/** One request to the daemon's prompt service. */
export interface AccessAsk {
  account: string;
  /** Absent = the whole account. */
  contact?: string;
  /**
   * Read only: the members of ONE conversation that all lack a rule. One answer covers every one
   * of them; `contact` is absent then. Two or more, or any number (none included) together with
   * `conversation`. A daemon that does not know this field would read the request as the whole
   * account, so the wire version moved with it.
   */
  contacts?: string[];
  /** With `contacts`: the conversation's title, shown in the prompt and never logged. */
  title?: string;
  /** With `contacts`: the group's id. "Session" and "always" then speak about the group, not its members. */
  conversation?: string;
  kind: Kind;
  /** The MCP process's stable id, or a CLI call's own: one process, one session. */
  session: string;
  /** A CLI call: the prompt offers no "for this session", the answer is once or always. */
  oneShot: boolean;
  /** Write only: the start of the text, shown in the notification and never logged. */
  preview?: string;
  /** Write only: the file names (not paths, not content) the message carries, shown in the notification. */
  attachments?: string[];
  /** Answer from the policy and the session's grants only; never show a prompt. */
  probe?: boolean;
}

export type AccessReply = { allowed: true; reason: AllowReason } | { allowed: false; reason: RefuseReason };

/** How a request reaches the daemon. `null` = no daemon answered. A rejection is a failed call. */
export interface AccessPort {
  request(ask: AccessAsk): Promise<AccessReply | null>;
}

/** Everything one enforcement needs: the policy as loaded now, who is asking, where to ask. */
export interface AccessGate {
  policy: AgentAccessPolicy;
  port: AccessPort;
  session: string;
  oneShot: boolean;
}

/** An agent request that was refused. `reason` is for tests and the write log, the message for people. */
export class AccessDeniedError extends Error {
  readonly reason: RefuseReason;
  constructor(message: string, reason: RefuseReason) {
    super(message);
    this.name = 'AccessDeniedError';
    this.reason = reason;
  }
}

export interface AccessTarget {
  account: string;
  contact?: string;
  /** Every member of the conversation a refusal speaks about, instead of one `contact`. */
  contacts?: readonly string[];
  /** With `contacts`: the group's id, for the example rule of a refusal. */
  conversation?: string;
  /** The conversation's title, for refusals about `contacts`. */
  title?: string;
  kind: Kind;
  /**
   * Write only: the id of the conversation `contact` is the address of. A group is read by a rule for
   * the conversation and written to by one for its address, and what may not be read may not be
   * written to either (ADR 0009 §1).
   */
  writesTo?: string;
  /** `SendBackend.isSelfAddress` answered yes. */
  self?: boolean;
  preview?: string;
  attachments?: string[];
  /**
   * The files are read off the person's disk by a path the agent named, so no rule and no session
   * grant stands in for a yes: only the person's own address passes without asking.
   */
  confirmFiles?: boolean;
}

const PREVIEW_CHARS = 80;

/** The start of a text on one line, for a notification. */
export function previewOf(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length === 0) return undefined;
  return flat.length <= PREVIEW_CHARS ? flat : `${flat.slice(0, PREVIEW_CHARS - 1)}…`;
}

/** A conversation by its title and size, never by a member's address. */
export function describeGroup(title: string | undefined, count: number): string {
  const shown = sanitizeName(title);
  // Nobody known in it: say no number instead of "0 members".
  if (count === 0)
    return shown === undefined ? _('a group') : fmt(_('the group “{title}”'), { title: shown });
  return shown === undefined
    ? fmt(_n('a group of {count} member', 'a group of {count} members', count), { count: String(count) })
    : fmt(_n('the group “{title}” ({count} member)', 'the group “{title}” ({count} members)', count), {
        title: shown,
        count: String(count),
      });
}

function describeTarget(target: Pick<AccessTarget, 'account' | 'contact' | 'contacts' | 'title'>): string {
  if (target.contacts !== undefined)
    return `${target.account}/${describeGroup(target.title, target.contacts.length)}`;
  return target.contact === undefined ? target.account : `${target.account}/${target.contact}`;
}

function exampleRule(target: AccessTarget): string {
  if (target.conversation !== undefined) {
    return JSON.stringify({ account: target.account, conversation: target.conversation, read: 'allow' });
  }
  const contact = target.contacts === undefined ? target.contact : '<member address>';
  return JSON.stringify({
    account: target.account,
    ...(contact === undefined ? {} : { contact }),
    [target.kind]: 'allow',
  });
}

function deniedBySwitch(target: AccessTarget): AccessDeniedError {
  return new AccessDeniedError(
    fmt(
      _(
        'access to {target} is refused — AI access is off: switch it on in Preferences → AI (or set ui.ai to true in the config)',
      ),
      { target: describeTarget(target) },
    ),
    'policy',
  );
}

function deniedByPolicy(target: AccessTarget, byDefault: boolean): AccessDeniedError {
  const what = describeTarget(target);
  const values = { target: what, rule: exampleRule(target) };
  if (byDefault) {
    return new AccessDeniedError(
      target.kind === 'write'
        ? fmt(
            _(
              'sending to {target} is refused — no agentAccess rule covers it and config.agentAccess.askWithoutRule is false; add a rule like {rule} to config.agentAccess.rules',
            ),
            values,
          )
        : fmt(
            _(
              'reading messages of {target} is refused — no agentAccess rule covers it and config.agentAccess.askWithoutRule is false; add a rule like {rule} to config.agentAccess.rules',
            ),
            values,
          ),
      'policy',
    );
  }
  return new AccessDeniedError(
    target.kind === 'write'
      ? fmt(
          _(
            'sending to {target} is denied by config.agentAccess.rules — change the rule to allow it, for example {rule}',
          ),
          values,
        )
      : fmt(
          _(
            'reading messages of {target} is denied by config.agentAccess.rules — change the rule to allow it, for example {rule}',
          ),
          values,
        ),
    'policy',
  );
}

function refusedAfterAsking(target: AccessTarget, reason: RefuseReason): AccessDeniedError {
  const values = { target: describeTarget(target), rule: exampleRule(target) };
  const verb = target.kind === 'write' ? 'send' : 'read';
  switch (reason) {
    case 'denied':
      return new AccessDeniedError(
        verb === 'send'
          ? fmt(_('sending to {target} was declined in the prompt'), values)
          : fmt(_('reading messages of {target} was declined in the prompt'), values),
        reason,
      );
    case 'denied-before':
      return new AccessDeniedError(
        verb === 'send'
          ? fmt(
              _(
                'sending to {target} was declined earlier in this session — it is not asked again; add a rule like {rule} to allow it',
              ),
              values,
            )
          : fmt(
              _(
                'reading messages of {target} was declined earlier in this session — it is not asked again; add a rule like {rule} to allow it',
              ),
              values,
            ),
        reason,
      );
    case 'timeout':
      return new AccessDeniedError(
        verb === 'send'
          ? fmt(_('sending to {target} was refused — nobody answered the prompt within 2 minutes'), values)
          : fmt(
              _('reading messages of {target} was refused — nobody answered the prompt within 2 minutes'),
              values,
            ),
        reason,
      );
    case 'dismissed':
      return new AccessDeniedError(
        verb === 'send'
          ? fmt(_('sending to {target} was refused — the prompt was dismissed'), values)
          : fmt(_('reading messages of {target} was refused — the prompt was dismissed'), values),
        reason,
      );
    case 'unavailable':
      return new AccessDeniedError(
        verb === 'send'
          ? fmt(
              _(
                'sending to {target} was refused — the prompt could not be shown (no notification service); add a rule like {rule} to config.agentAccess.rules',
              ),
              values,
            )
          : fmt(
              _(
                'reading messages of {target} was refused — the prompt could not be shown (no notification service); add a rule like {rule} to config.agentAccess.rules',
              ),
              values,
            ),
        reason,
      );
    case 'policy':
      return deniedByPolicy(target, false);
  }
}

function noDaemon(target: AccessTarget, cause?: unknown): AccessDeniedError {
  const values = { target: describeTarget(target), rule: exampleRule(target) };
  const error = new AccessDeniedError(
    target.kind === 'write'
      ? fmt(
          _(
            'sending to {target} needs approval, but `curlew daemon` is not running, so nobody can be asked — start it, or add a rule like {rule} to config.agentAccess.rules',
          ),
          values,
        )
      : fmt(
          _(
            'reading messages of {target} needs approval, but `curlew daemon` is not running, so nobody can be asked — start it, or add a rule like {rule} to config.agentAccess.rules',
          ),
          values,
        ),
    'unavailable',
  );
  if (cause !== undefined) error.cause = cause;
  return error;
}

/**
 * Settle one account/contact/kind for an agent: return why it may go on, or throw an
 * `AccessDeniedError` that says what to do about it. The returned reason is what the write log
 * records.
 */
export async function requireAccess(gate: AccessGate, target: AccessTarget): Promise<AllowReason> {
  const resolution = resolve(gate.policy, {
    account: target.account,
    contact: target.contact,
    kind: target.kind,
    self: target.self,
  });
  if (
    target.writesTo !== undefined &&
    resolution.reason !== 'self' &&
    resolution.reason !== 'off' &&
    conversationReadMode(gate.policy, target.account, target.writesTo) === 'deny'
  ) {
    throw new AccessDeniedError(
      fmt(
        _(
          'sending to {target} is denied by config.agentAccess.rules — a rule denies reading that chat, and what an agent may not read it may not write to',
        ),
        { target: describeTarget(target) },
      ),
      'policy',
    );
  }
  const needsYes = target.confirmFiles === true && resolution.reason !== 'self';
  if (resolution.mode === 'allow' && !needsYes) {
    return resolution.reason === 'default' || resolution.reason === 'off' ? 'rule' : resolution.reason;
  }
  if (resolution.mode === 'deny') {
    if (resolution.reason === 'off') throw deniedBySwitch(target);
    throw deniedByPolicy(target, resolution.reason === 'default');
  }

  return askPort(gate, target, {
    ...(target.contact === undefined ? {} : { contact: target.contact }),
    ...(target.preview === undefined ? {} : { preview: target.preview }),
    ...(target.attachments === undefined ? {} : { attachments: target.attachments }),
  });
}

/** Put one request to the daemon; its answer is the reason to go on, or a refusal that names the target. */
async function askPort(
  gate: AccessGate,
  target: AccessTarget,
  fields: Partial<AccessAsk>,
): Promise<AllowReason> {
  let reply: AccessReply | null;
  try {
    reply = await gate.port.request({
      account: target.account,
      ...(fields.contact === undefined ? {} : { contact: fields.contact }),
      ...(fields.contacts === undefined ? {} : { contacts: fields.contacts }),
      ...(fields.title === undefined ? {} : { title: fields.title }),
      ...(fields.conversation === undefined ? {} : { conversation: fields.conversation }),
      kind: target.kind,
      session: gate.session,
      oneShot: gate.oneShot,
      ...(fields.preview === undefined ? {} : { preview: fields.preview }),
      ...(fields.attachments === undefined ? {} : { attachments: fields.attachments }),
    });
  } catch (error) {
    throw noDaemon(target, error);
  }
  if (reply === null) throw noDaemon(target);
  if (reply.allowed) return reply.reason;
  throw refusedAfterAsking(target, reply.reason);
}

export interface RequireAllOptions {
  /** The conversation's title: a group prompt and its refusals name it instead of a member. */
  title?: string;
  /** A group's id: a `read` rule for it covers every member, and the prompt asks about the group. */
  conversation?: string;
  /** `false`: honour a rule for `conversation`, but ask about the members (a mail thread). */
  askAboutGroup?: boolean;
  /**
   * More addresses of the same people. They are never asked about and never needed, but an explicit
   * `read: deny` on one of them still closes the conversation.
   */
  otherAddresses?: readonly string[];
  /** Somebody in it has no address a rule could name: the group's or the account's rule has to cover them. */
  someUnnamed?: boolean;
}

/**
 * `requireAccess` for every contact of one message or conversation; all of them must pass.
 *
 * A read of several contacts asks ONCE: the policy settles every contact first (a `deny` refuses
 * before anything is shown), the ones that still `ask` go to the daemon as one request, and its
 * one answer applies to all of them. Refusals name the conversation, never one member.
 */
export async function requireAccessAll(
  gate: AccessGate,
  account: string,
  contacts: readonly string[],
  kind: Kind,
  options: RequireAllOptions = {},
): Promise<void> {
  const members = [...new Set(contacts)];
  const { conversation, title } = options;
  const isGroup = kind === 'read' && conversation !== undefined;
  const asksAboutGroup = isGroup && options.askAboutGroup !== false;
  const target: AccessTarget =
    asksAboutGroup || (kind === 'read' && members.length > 1)
      ? { account, contacts: members, title, kind, ...(asksAboutGroup ? { conversation } : {}) }
      : { account, contact: members[0], kind };
  if (kind === 'read' && !gate.policy.off) {
    // Someone's own `deny` beats the group rule; without one the group rule decides (ADR 0026).
    const known = [...members, ...(options.otherAddresses ?? [])];
    if (known.some((address) => memberReadDenied(gate.policy, account, address))) {
      throw deniedByPolicy(target, false);
    }
    const mode = isGroup ? conversationReadMode(gate.policy, account, conversation) : undefined;
    if (mode === 'allow') return;
    if (mode === 'deny') throw deniedByPolicy(target, false);
  }
  // Whoever has no address is settled by the account's rule, and so is a group nobody is known in.
  const scopes: Array<string | undefined> =
    members.length === 0 || options.someUnnamed ? [...members, undefined] : members;
  if (target.contacts === undefined) {
    for (const contact of scopes) await requireAccess(gate, { account, contact, kind });
    return;
  }
  const asking: Array<string | undefined> = [];
  for (const contact of scopes) {
    const resolution = resolve(gate.policy, { account, contact, kind });
    if (resolution.mode === 'deny') {
      if (resolution.reason === 'off') throw deniedBySwitch(target);
      throw deniedByPolicy(target, resolution.reason === 'default');
    }
    if (resolution.mode === 'ask') asking.push(contact);
  }
  if (asking.length === 0) return;
  const unnamedAsks = asking.includes(undefined);
  // The daemon settles a list of members by their rules, which say nothing about the one without an
  // address: name nobody then, so that it asks about the group.
  const askedMembers = unnamedAsks ? [] : asking.filter((contact) => contact !== undefined);
  if (unnamedAsks && !asksAboutGroup) {
    await askPort(gate, target, {});
    return;
  }
  await askPort(
    gate,
    target,
    askedMembers.length === 1 && !asksAboutGroup
      ? { contact: askedMembers[0] }
      : {
          contacts: askedMembers,
          ...(title === undefined ? {} : { title }),
          ...(asksAboutGroup ? { conversation } : {}),
        },
  );
}

/**
 * Keep the items an agent may read, never prompting: a search spans contacts, and a prompt per
 * hit would be a flood. An item is kept when every contact resolves to `allow` — by rule, or by a
 * grant of this session, which only the daemon knows and a `probe` asks for. What is not kept is
 * counted, so the caller can say that something was withheld.
 */
export async function filterByAccess<T>(
  gate: AccessGate,
  items: readonly T[],
  pick: (item: T) => { account: string; contacts: readonly string[] },
): Promise<{ kept: T[]; withheld: number }> {
  const memo = new Map<string, boolean>();
  const allowed = async (account: string, contact: string | undefined): Promise<boolean> => {
    const key = JSON.stringify([account, contact ?? null]);
    const known = memo.get(key);
    if (known !== undefined) return known;
    const resolution = resolve(gate.policy, { account, contact, kind: 'read' });
    let ok = resolution.mode === 'allow';
    if (resolution.mode === 'ask') {
      try {
        const reply = await gate.port.request({
          account,
          ...(contact === undefined ? {} : { contact }),
          kind: 'read',
          session: gate.session,
          oneShot: gate.oneShot,
          probe: true,
        });
        ok = reply?.allowed === true;
      } catch {
        ok = false;
      }
    }
    memo.set(key, ok);
    return ok;
  };
  const kept: T[] = [];
  for (const item of items) {
    const { account, contacts } = pick(item);
    const list: Array<string | undefined> = contacts.length === 0 ? [undefined] : [...contacts];
    let pass = true;
    for (const contact of list) {
      if (!(await allowed(account, contact))) {
        pass = false;
        break;
      }
    }
    if (pass) kept.push(item);
  }
  return { kept, withheld: items.length - kept.length };
}

/**
 * The config with an `allow` rule for one request added or widened — what "Always" writes.
 * An existing rule for the same scope keeps what it says about the other kind. Migrated rules are
 * never touched: they already allow both kinds, and saving drops them anyway.
 */
export function withAllowRule(
  config: CurlewConfig,
  target: Pick<AccessTarget, 'account' | 'contact' | 'kind'> & {
    contacts?: readonly string[];
    conversation?: string;
  },
): CurlewConfig {
  if (target.contacts !== undefined) {
    return target.contacts.reduce(
      (current, contact) => withAllowRule(current, { account: target.account, contact, kind: target.kind }),
      config,
    );
  }
  const same = (rule: PolicyRule): boolean =>
    !rule.migrated &&
    rule.account === target.account &&
    rule.contact === target.contact &&
    rule.conversation === target.conversation;
  const existing = config.agentAccess.rules.find(same);
  const rules = existing
    ? config.agentAccess.rules.map((rule) => (rule === existing ? { ...rule, [target.kind]: 'allow' } : rule))
    : [
        ...config.agentAccess.rules,
        {
          account: target.account,
          ...(target.contact === undefined ? {} : { contact: target.contact }),
          ...(target.conversation === undefined ? {} : { conversation: target.conversation }),
          [target.kind]: 'allow',
        } as PolicyRule,
      ];
  return { ...config, agentAccess: { ...config.agentAccess, rules } };
}
