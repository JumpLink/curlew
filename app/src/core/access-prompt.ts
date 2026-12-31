/**
 * What the access prompt says and which answers it offers (ADR 0009). Pure — no Gio, no GTK — so
 * the daemon's notification and the window's dialog read the same words and the same choices.
 */

import { _, _n, fmt } from '@curlew/protocol';
import type { PromptChoice } from './access-broker.ts';
import type { AccessAsk } from './access.ts';
import { sanitizeName } from './lib/contact-name.ts';

/** The fields of a request the person is shown — nothing else of it ever leaves the daemon. */
export type PromptAsk = Pick<
  AccessAsk,
  | 'kind'
  | 'account'
  | 'contact'
  | 'contacts'
  | 'title'
  | 'preview'
  | 'attachments'
  | 'oneShot'
  | 'conversation'
>;

/** The text fields of a request — everything the person is shown, and nothing else (no session, no probe). */
export function toPromptAsk(ask: AccessAsk): PromptAsk {
  return {
    kind: ask.kind,
    account: ask.account,
    ...(ask.contact === undefined ? {} : { contact: ask.contact }),
    ...(ask.contacts === undefined ? {} : { contacts: [...ask.contacts] }),
    ...(ask.title === undefined ? {} : { title: ask.title }),
    ...(ask.preview === undefined ? {} : { preview: ask.preview }),
    ...(ask.attachments === undefined ? {} : { attachments: [...ask.attachments] }),
    ...(ask.conversation === undefined ? {} : { conversation: ask.conversation }),
    oneShot: ask.oneShot,
  };
}

/** The answers a person can give, as the daemon's broker knows them. */
export type AnswerChoice = Extract<PromptChoice, 'once' | 'session' | 'always' | 'always-group' | 'deny'>;

/** The action keys on the wire; `deny` is a button of its own, not just a closed notification. */
export const ACTION_CHOICES: Record<string, AnswerChoice> = {
  once: 'once',
  session: 'session',
  always: 'always',
  'always-group': 'always-group',
  deny: 'deny',
};

/** What the notification says, in the person's language. Exported for the tests. */
export function promptText(ask: PromptAsk, name?: string): { summary: string; body: string } {
  if (ask.contacts !== undefined && ask.kind === 'read') {
    const count = ask.contacts.length;
    const title = sanitizeName(ask.title);
    const values = { count: String(count), account: ask.account, title: title ?? '' };
    const head =
      count === 0
        ? title === undefined
          ? fmt(_('Messages of a group ({account}).'), values)
          : fmt(_('Messages of the group “{title}” ({account}).'), values)
        : title === undefined
          ? fmt(
              _n(
                'Messages of a group with {count} member without a rule ({account}).',
                'Messages of a group with {count} members without a rule ({account}).',
                count,
              ),
              values,
            )
          : fmt(
              _n(
                'Messages of the group “{title}” — {count} member without a rule ({account}).',
                'Messages of the group “{title}” — {count} members without a rule ({account}).',
                count,
              ),
              values,
            );
    return {
      summary: _('An agent wants to read a group'),
      body:
        ask.conversation === undefined
          ? `${head}\n${_('One answer applies to all of them.')}`
          : `${head}\n${_('The answer covers everyone in the group, also members who join later, but not their one-to-one chats.')}`,
    };
  }
  const address = ask.contact === undefined ? ask.account : ask.contact;
  // `name` is the daemon's own lookup, never a field of the request (an agent could mislead).
  const shown = sanitizeName(name);
  const target =
    shown === undefined || ask.contact === undefined
      ? address
      : fmt(_('{name} ({address})'), { name: shown, address });
  const values = { contact: target, account: ask.account, preview: ask.preview ?? '' };
  if (ask.kind === 'write') {
    const head =
      ask.preview === undefined
        ? fmt(_('To {contact} ({account}).'), values)
        : fmt(_('To {contact} ({account}): “{preview}”'), values);
    const files = (ask.attachments ?? []).map((n) => sanitizeName(n) ?? '').filter((n) => n !== '');
    return {
      summary: _('An agent wants to send a message'),
      body:
        files.length === 0 ? head : `${head}\n${fmt(_('Attachments: {files}'), { files: files.join(', ') })}`,
    };
  }
  return {
    summary: _('An agent wants to read messages'),
    body: fmt(_('Messages of {contact} ({account}).'), values),
  };
}

export function actionsFor(ask: PromptAsk): string[] {
  return [
    'once',
    _('Allow once'),
    ...(ask.oneShot ? [] : ['session', _('For this session')]),
    // A question about a group has one lasting answer, for the group. A rule per member would open
    // the one-to-one chats of all of them and still miss whoever joins next.
    ...(ask.conversation === undefined || ask.contacts === undefined
      ? ['always', _('Always')]
      : ['always-group', _('Always for this group')]),
    'deny',
    _('Deny'),
  ];
}

/** The buttons of the prompt as the portal wants them; the action names carry no `app.` prefix. */
export function portalButtons(ask: PromptAsk): Array<{ action: string; label: string }> {
  const flat = actionsFor(ask);
  const buttons: Array<{ action: string; label: string }> = [];
  for (let i = 0; i < flat.length; i += 2) buttons.push({ action: flat[i], label: flat[i + 1] });
  return buttons;
}
