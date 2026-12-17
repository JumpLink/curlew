/**
 * The SMS backend — a `delivery` driver over ModemManager, plus the send port.
 *
 * One account at most: the modem. Its id is fixed (`SMS_ACCOUNT_ID`), never the number or IMEI.
 * The modem is opened through an injected `ModemOpener`, so everything here runs on Node against
 * an in-memory modem; the real one is `modem.gjs.ts`, loaded on first use.
 */

import { _, visibleAccounts } from '@curlew/protocol';
import type {
  BackendAccount,
  BackendContext,
  DeliveryBackend,
  DeliveryConnectOptions,
  DeliverySession,
  ListAccountsOptions,
  MessageSender,
  SendBackend,
  SendPermit,
} from '@curlew/protocol';
import { SMS_ACCOUNT_ID, SMS_MANIFEST } from './manifest.ts';
import { ModemUnusableError } from './port.ts';
import type { ModemOpener, ModemPort } from './port.ts';
import { SmsSender, SmsTransientError } from './send.ts';
import { SmsSession } from './session.ts';

const openSystemModem: ModemOpener = async () => {
  const { openModemManager } = await import('./modem.gjs.ts');
  return openModemManager();
};

/**
 * Whether this machine has a modem that can do messaging, for the Protocols page: SMS is offered when
 * one is there and greyed out with this reason when not. Rejects with the reason.
 */
export async function modemReady(open: ModemOpener = openSystemModem): Promise<void> {
  let port: ModemPort | null = null;
  try {
    port = await open();
  } catch (err) {
    if (err instanceof ModemUnusableError) throw new Error(err.message);
    port = null;
  }
  if (port === null) throw new Error(_('No modem with text messaging found on this device'));
  await port.close();
}

export class SmsBackend implements DeliveryBackend, SendBackend {
  readonly manifest = SMS_MANIFEST;
  readonly kind = 'delivery' as const;
  private readonly context: BackendContext;
  private readonly open: ModemOpener;

  constructor(context: BackendContext, open: ModemOpener = openSystemModem) {
    this.context = context;
    this.open = open;
  }

  async listAccounts(options?: ListAccountsOptions): Promise<BackendAccount[]> {
    // A modem without a usable SIM is still this device's modem: the account stays, the daemon
    // keeps trying it, and its connect says why it cannot receive until the SIM is back.
    let present = false;
    try {
      const port = await this.open();
      if (port !== null) {
        present = true;
        await port.close();
      }
    } catch (err) {
      present = err instanceof ModemUnusableError;
    }
    if (!present) return [];
    return visibleAccounts(
      this.context,
      [{ id: SMS_ACCOUNT_ID, identity: 'SMS', provider: 'ModemManager' }],
      options,
    );
  }

  private async modem(accountId: string): Promise<ModemPort> {
    if (accountId !== SMS_ACCOUNT_ID) throw new Error(_('there is no such SMS account'));
    let port: ModemPort | null;
    try {
      port = await this.open();
    } catch (err) {
      if (err instanceof ModemUnusableError) throw new SmsTransientError(err.message, { cause: err });
      throw err;
    }
    if (port === null) {
      throw new SmsTransientError(_('no modem found — is ModemManager running and a SIM inserted?'));
    }
    return port;
  }

  async connect(accountId: string, options: DeliveryConnectOptions): Promise<DeliverySession> {
    return new SmsSession(await this.modem(accountId), options.mode);
  }

  async openSender(accountId: string, permit: SendPermit): Promise<MessageSender> {
    return new SmsSender(await this.modem(accountId), permit);
  }
}
