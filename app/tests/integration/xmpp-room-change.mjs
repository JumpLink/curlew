// Integration test: curlew edits and retracts its own message in a ROOM of a real XMPP server.
//
//   1. A throwaway Prosody (podman, see xmpp-fixture.mjs); bob creates and joins the room, alice
//      has it bookmarked.
//   2. curlew on GJS (xmpp-room-change.ts) logs in as alice, sends into the room, edits the
//      message and takes it back, reading the room archive after each step.
//   3. Here, bob's side of the wire is checked: the correction names the message by the id its
//      sender gave it (XEP-0308), the retraction by the stanza-id the ROOM gave it (XEP-0424 §5.2),
//      and the room archive, read back by curlew, shows the edit and then no message.
//
// Skipped (exit 0, reason printed) when podman or openssl is missing.
// Run: `gjsify workspace curlew-cli test:xmpp-room`.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert';
import { xml } from '@xmpp/client';
import { makeMember, startProsody, unavailable } from './xmpp-fixture.mjs';

const skip = unavailable();
if (skip) {
  console.log(`SKIP xmpp room integration: ${skip}`);
  process.exit(0);
}

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, '..', '..');
const gjsify = join(appRoot, '..', 'node_modules', '.bin', 'gjsify');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOM = 'orga@conference.localhost';
const outfile = join(appRoot, 'dist', 'xmpp-room-change.gjs.mjs');

let server = null;
let failed = false;
try {
  server = await startProsody();
  console.log(`prosody up: websocket :${server.wsPort}`);

  const alice = await server.connect('alice');
  await alice.iqCaller.set(
    xml(
      'query',
      { xmlns: 'jabber:iq:private' },
      xml(
        'storage',
        { xmlns: 'storage:bookmarks' },
        xml('conference', { jid: ROOM, name: 'Orga', autojoin: 'true' }, xml('nick', {}, 'alice')),
      ),
    ),
  );
  await alice.stop();

  // Bob creates the room and records everything the room sends him.
  const bob = await server.connect('bob');
  const seen = [];
  bob.on('stanza', (s) => {
    if (s.is('message') && s.attrs.type === 'groupchat') seen.push(s);
  });
  await bob.send(
    xml('presence', { to: `${ROOM}/bob` }, xml('x', { xmlns: 'http://jabber.org/protocol/muc' })),
  );
  await sleep(500);
  await makeMember(bob, ROOM, 'alice@localhost');

  spawnSync(gjsify, ['build', join(here, 'xmpp-room-change.ts'), '--app', 'gjs', '--outfile', outfile], {
    cwd: appRoot,
    stdio: 'ignore',
  });
  const env = {
    ...process.env,
    CURLEW_XMPP_IT: JSON.stringify({
      dataDir: join(server.dir, 'data'),
      jid: 'alice@localhost',
      password: server.passwords.alice,
      service: server.WS,
      room: ROOM,
    }),
  };
  const out = spawnSync(gjsify, ['run', outfile], { cwd: appRoot, env, encoding: 'utf8', timeout: 180_000 });
  const line = out.stdout.split('\n').find((l) => l.startsWith('RESULT '));
  if (!line) throw new Error(`curlew failed (exit ${out.status}):\n${out.stderr.slice(-3000)}`);
  const stages = JSON.parse(line.slice(7));
  await sleep(300);

  const texts = (list) => list.map((m) => `${m.text}${m.edited ? ' (edited)' : ''}`);
  assert.deepStrictEqual(texts(stages.afterSend), ['Hello room']);
  assert.deepStrictEqual(
    texts(stages.afterEdit),
    ['Fixed room (edited)'],
    'the edit is applied to the archive',
  );
  assert.deepStrictEqual(stages.afterDelete, [], 'the retracted message is gone from the archive');

  // The wire, as bob received it.
  const original = seen.find((s) => s.getChildText('body') === 'Hello room');
  assert(original, 'bob never saw the message');
  const stanzaId = original.getChild('stanza-id', 'urn:xmpp:sid:0')?.attrs.id;
  const originId = original.getChild('origin-id', 'urn:xmpp:sid:0')?.attrs.id ?? original.attrs.id;
  assert(stanzaId, 'the room gave the message no stanza-id');
  assert.notStrictEqual(stanzaId, originId, 'the two ids differ, so the test tells them apart');
  const correction = seen.find((s) => s.getChild('replace', 'urn:xmpp:message-correct:0'));
  assert(correction, 'bob saw no correction');
  assert.strictEqual(correction.getChild('replace', 'urn:xmpp:message-correct:0').attrs.id, originId);
  const retraction = seen.find((s) => s.getChild('retract', 'urn:xmpp:message-retract:1'));
  assert(retraction, 'bob saw no retraction');
  assert.strictEqual(
    retraction.getChild('retract', 'urn:xmpp:message-retract:1').attrs.id,
    stanzaId,
    'a room retraction names the stanza-id the room gave',
  );
  await bob.stop();
  console.log('xmpp room integration OK');
} catch (err) {
  failed = true;
  console.error('xmpp room integration FAILED:', err instanceof Error ? (err.stack ?? err.message) : err);
  if (server) console.error(`--- prosody log ---\n${server.logs()}`);
} finally {
  server?.stop();
  rmSync(outfile, { force: true });
}
process.exit(failed ? 1 : 0);
