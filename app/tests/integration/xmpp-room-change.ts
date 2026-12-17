/**
 * The GJS half of the room edit/retract integration test: curlew's real XMPP sender writes into a
 * room of a local test server, edits the message, takes it back, and reads the archive after each
 * step as the window would — remote id and client id from the index, not from the send. Prints one
 * `RESULT <json>` line for the orchestrator (`xmpp-room-change.mjs`), which checks the wire.
 *
 * Input (environment, never real accounts): CURLEW_XMPP_IT = {"dataDir", "jid", "password", "service", "room"}
 */

import type { AccountPrompter } from '@curlew/protocol';
import {
  listConversations,
  getConversation,
  migrate,
  openIndexDb,
  rebuildConversations,
  syncChats,
} from '@curlew/store';
import { XmppBackend } from '@curlew/xmpp';
import { join } from 'node:path';

interface Input {
  dataDir: string;
  jid: string;
  password: string;
  service: string;
  room: string;
}

const input = JSON.parse(process.env.CURLEW_XMPP_IT ?? '{}') as Input;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let ok = false;
try {
  const backend = new XmppBackend({
    settings: {},
    env: {},
    secretsDir: join(input.dataDir, 'secrets', 'xmpp'),
  });
  const answers = [input.jid, input.password, input.service];
  const prompter: AccountPrompter = {
    ask: async () => answers.shift() ?? '',
    notify: (message) => console.error(message),
  };
  await backend.addAccount(prompter);
  const [account] = await backend.listAccounts();
  const db = openIndexDb(join(input.dataDir, 'index.db'));
  migrate(db);

  /** What the window would show of the room now: text, edit mark and the two ids a change needs. */
  const roomNow = async () => {
    await sleep(800);
    await syncChats(db, backend);
    rebuildConversations(db);
    const chat = listConversations(db).find((c) => c.kind === 'group');
    const shown = chat ? getConversation(db, chat.id, { includeBodies: true }) : null;
    return (shown?.messages ?? []).map((m) => ({
      text: m.bodyText ?? null,
      fromSelf: m.fromSelf,
      edited: m.editedAt !== null && m.editedAt !== undefined,
      remoteId: m.ref.remoteId,
      clientId: m.clientId ?? null,
    }));
  };

  const sender = await backend.openSender(account.id, { account: account.id, addresses: [input.room] });
  const stages: Record<string, unknown> = {};
  try {
    const sent = await sender.send({ to: input.room, text: 'Hello room' });
    stages.sent = { id: sent.id };
    const first = await roomNow();
    stages.afterSend = first;
    const mine = first.find((m) => m.fromSelf && m.text === 'Hello room');
    if (!mine) throw new Error(`the sent message is not in the room archive: ${JSON.stringify(first)}`);
    if (!mine.remoteId) throw new Error('the archived message has no remote id');
    const target = { remoteId: mine.remoteId, clientId: mine.clientId ?? undefined, fromSelf: true };
    await sender.edit?.({ to: input.room, target, text: 'Fixed room' });
    stages.afterEdit = await roomNow();
    await sender.delete?.({ to: input.room, target });
    stages.afterDelete = await roomNow();
  } finally {
    await sender.close();
  }
  db.close();
  console.log(`RESULT ${JSON.stringify(stages)}`);
  ok = true;
} catch (err) {
  console.error(
    'xmpp room integration FAILED:',
    err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : err,
  );
}
process.exit(ok ? 0 : 1);
