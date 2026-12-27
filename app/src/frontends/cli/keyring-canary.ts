/**
 * `curlew keyring-canary <write|read|remove> <dir>` — create a made-up mail account the way
 * "Add Account → Mail" does, read its password back, remove it. A package smoke test runs the
 * three steps as three processes, so `read` proves that the platform's keyring kept the password.
 *
 * The account is `canary@example.org`; its file goes into `<dir>`, its password (taken from
 * `CURLEW_KEYRING_CANARY_PASSWORD`) into the REAL keyring under `curlew/mail/<id>` until
 * `remove`. No server, no index, no config: discovery answers nothing and the login is not tried.
 * Off unless `CURLEW_CLI_ADDON_CANARY=1`, hidden from `--help`.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CommandModule } from 'yargs';

import { addMailAccount, ownMailTarget, readOwnAccounts, removeOwnAccount } from '@curlew/imap';
import { openSecretStore, secretStoreInfo } from '@gjsify/secret-store';

import { runtimeName } from '../../core/runtime.ts';
import { runAndExit } from './output.ts';

export type KeyringCanaryStep = 'write' | 'read' | 'remove';

export interface KeyringCanaryReport {
  /** Marker, so a driver can find this line in a stream of runtime warnings. */
  canary: 'keyring';
  step: KeyringCanaryStep;
  runtime: string;
  /** `libsecret`, `keychain` or `wincred`. */
  driver: string;
  ok: true;
}

const ADDRESS = 'canary@example.org';

function onlyAccount(dir: string) {
  const [entry] = readOwnAccounts(dir);
  if (!entry) throw new Error('keyring-canary: no account in that directory, run `write` first');
  return entry;
}

async function write(dir: string, password: string): Promise<void> {
  // In the order "Add Account → Mail" asks when a domain publishes no settings.
  const answers = [ADDRESS, password, 'imap.example.org', 'smtp.example.org'];
  await addMailAccount(
    dir,
    { ask: async () => answers.shift() ?? '', notify: () => {} },
    { fetchText: async () => null, testLogin: async () => {} },
  );
  for (const file of readdirSync(dir)) {
    if (readFileSync(join(dir, file)).includes(password)) {
      throw new Error('keyring-canary: the password is in an account file');
    }
  }
}

async function read(dir: string, password: string): Promise<void> {
  const [id, record] = onlyAccount(dir);
  if ((await ownMailTarget(dir, id, record).getPassword()) !== password) {
    throw new Error('keyring-canary: the keyring returned another password');
  }
}

async function remove(dir: string): Promise<void> {
  const [id] = onlyAccount(dir);
  await removeOwnAccount(dir, id);
  if ((await (await openSecretStore(`curlew/mail/${id}`)).get('password')) !== null) {
    throw new Error('keyring-canary: the password is still in the keyring');
  }
}

export async function runKeyringCanary(
  step: KeyringCanaryStep,
  dir: string,
  password: string,
): Promise<KeyringCanaryReport> {
  if (!password) throw new Error('keyring-canary: set CURLEW_KEYRING_CANARY_PASSWORD');
  if (step === 'write') await write(dir, password);
  else if (step === 'read') await read(dir, password);
  else await remove(dir);
  return { canary: 'keyring', step, runtime: runtimeName(), driver: secretStoreInfo().driver, ok: true };
}

export const keyringCanaryCommand: CommandModule<object, { step: KeyringCanaryStep; dir: string }> = {
  command: 'keyring-canary <step> <dir>',
  // `false` hides it from --help; it is a probe, not a feature.
  describe: false,
  builder: (yargs) =>
    yargs
      .positional('step', { choices: ['write', 'read', 'remove'] as const, demandOption: true })
      .positional('dir', { type: 'string', demandOption: true }),
  handler: (argv) => {
    if (process.env.CURLEW_CLI_ADDON_CANARY !== '1') {
      console.error('keyring-canary is a test probe — set CURLEW_CLI_ADDON_CANARY=1 to run it');
      process.exit(1);
    }
    runAndExit(
      () => runKeyringCanary(argv.step, argv.dir, process.env.CURLEW_KEYRING_CANARY_PASSWORD ?? ''),
      {
        print: (report) => console.log(JSON.stringify(report)),
      },
    );
  },
};
