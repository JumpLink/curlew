/**
 * The banner for a locked keyring: without it the mail passwords cannot be read, and the person
 * would only notice that no mail arrives. Its button opens the keyring's own password prompt.
 */

import Adw from 'gi://Adw?version=1';
import { _ } from '@curlew/protocol';

import { backendAccountsList } from '../core/actions/accounts.ts';
import { followKeyringLock } from '../core/lib/keyring-lock.ts';

/** Only a person with a mail account needs the keyring; the chats keep their sessions elsewhere. */
async function hasMailAccounts(): Promise<boolean> {
  try {
    return (await backendAccountsList('mail')).accounts.length > 0;
  } catch {
    return false;
  }
}

export function createKeyringBanner(): { banner: Adw.Banner; stop: () => void } {
  const banner = new Adw.Banner({
    title: _('The keyring is locked. Curlew cannot fetch or send email until it is unlocked.'),
    buttonLabel: _('Unlock'),
    revealed: false,
  });
  let locked = false;
  const lock = followKeyringLock((state) => {
    locked = state === true;
    if (!locked) banner.set_revealed(false);
    else void hasMailAccounts().then((has) => banner.set_revealed(has && locked));
  });
  banner.connect('button-clicked', () => {
    // A prompt that was dismissed leaves the banner: the keyring is still locked.
    lock.unlock().catch((error: unknown) => console.error(`curlew window: keyring: ${String(error)}`));
  });
  return { banner, stop: lock.stop };
}
