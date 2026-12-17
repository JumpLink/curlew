// A throwaway Prosody for the XMPP integration tests: podman, mod_mam and mod_muc_mam, two
// synthetic accounts (`alice`, `bob`) on `localhost`, a MUC component `conference.localhost`. The
// container and the test certificate live only as long as the test; `stop()` removes both.
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client, xml } from '@xmpp/client';

const IMAGE = 'docker.io/prosodyim/prosody:13.0';

const run = (cmd, args, options = {}) =>
  String(execFileSync(cmd, args, { encoding: 'utf8', ...options }) ?? '').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function have(cmd, args = ['--version']) {
  return spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
}

/** Why the server cannot run here, or null. */
export function unavailable() {
  if (!have('podman')) return 'podman is not installed (needed to run a local Prosody)';
  if (!have('openssl', ['version'])) return 'openssl is not installed (needed for the test certificate)';
  return null;
}

const config = `
plugin_paths = {}
admins = {}
modules_enabled = {
  "disco"; "roster"; "saslauth"; "tls"; "private"; "pep"; "bookmarks"; "offline";
  "mam"; "ping"; "http"; "websocket";
}
modules_disabled = { "s2s" }
authentication = "internal_hashed"
storage = "internal"
data_path = "/var/lib/prosody"
pidfile = "/var/run/prosody/prosody.pid"
log = { info = "*console" }
c2s_require_encryption = false
allow_unencrypted_plain_auth = false
archive_expires_after = "never"
default_archive_policy = true
http_ports = { 5280 }
http_interfaces = { "*" }
https_ports = {}
c2s_direct_tls_ports = { 5223 }
c2s_ports = { 5222 }
cross_domain_websocket = true
consider_websocket_secure = false
VirtualHost "localhost"
  ssl = { certificate = "/etc/prosody/certs/localhost.crt"; key = "/etc/prosody/certs/localhost.key"; }
Component "conference.localhost" "muc"
  modules_enabled = { "muc_mam" }
  muc_room_locking = false
  muc_room_default_public = true
  muc_room_default_persistent = true
  muc_log_by_default = true
  muc_log_all_rooms = true
`;

/**
 * The room's archive is read by members, so its owner makes `jid` one — what a real room does for
 * the people who belong to it. Without it Prosody answers "not joined".
 */
export async function makeMember(owner, room, jid) {
  await owner.iqCaller.set(
    xml(
      'query',
      { xmlns: 'http://jabber.org/protocol/muc#admin' },
      xml('item', { affiliation: 'member', jid }),
    ),
    room,
  );
}

export async function startProsody() {
  const dir = mkdtempSync(join(tmpdir(), 'curlew-xmpp-it-'));
  const name = `curlew-xmpp-it-${process.pid}`;
  const passwords = {
    alice: `alice-${Math.random().toString(36).slice(2)}`,
    bob: `bob-${Math.random().toString(36).slice(2)}`,
  };
  const stop = () => {
    spawnSync('podman', ['rm', '-f', name], { stdio: 'ignore' });
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    writeFileSync(join(dir, 'prosody.cfg.lua'), config);
    run(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost',
        '-addext',
        'basicConstraints=critical,CA:TRUE',
        '-keyout',
        join(dir, 'localhost.key'),
        '-out',
        join(dir, 'localhost.crt'),
      ],
      { stdio: 'ignore' },
    );
    // Throwaway key of a throwaway container: readable by the prosody user inside.
    chmodSync(join(dir, 'localhost.key'), 0o644);

    run('podman', ['create', '--name', name, '-p', '127.0.0.1::5280', '-p', '127.0.0.1::5223', IMAGE]);
    run('podman', ['cp', join(dir, 'prosody.cfg.lua'), `${name}:/etc/prosody/prosody.cfg.lua`]);
    run('podman', ['cp', join(dir, 'localhost.crt'), `${name}:/etc/prosody/certs/localhost.crt`]);
    run('podman', ['cp', join(dir, 'localhost.key'), `${name}:/etc/prosody/certs/localhost.key`]);
    run('podman', ['start', name]);
    const port = (inner) =>
      run('podman', ['port', name, `${inner}/tcp`])
        .split('\n')[0]
        .split(':')
        .pop();
    const wsPort = port(5280);
    const tlsPort = port(5223);
    for (let i = 0; ; i++) {
      const probe = spawnSync('curl', [
        '-s',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        `http://127.0.0.1:${wsPort}/`,
      ]);
      if (probe.stdout?.toString() !== '000' && probe.status === 0) break;
      if (i > 50) throw new Error('prosody did not come up');
      await sleep(200);
    }
    for (const [user, password] of Object.entries(passwords)) {
      run('podman', ['exec', name, 'prosodyctl', 'register', user, 'localhost', password]);
    }
    const WS = `ws://localhost:${wsPort}/xmpp-websocket`;
    const connect = async (username, resource = 'setup') => {
      const c = client({
        service: WS,
        domain: 'localhost',
        username,
        password: passwords[username],
        resource,
      });
      c.on('error', () => {});
      await c.start();
      return c;
    };
    return {
      name,
      dir,
      WS,
      wsPort,
      tlsPort,
      certificate: join(dir, 'localhost.crt'),
      passwords,
      connect,
      logs: () => {
        const logs = spawnSync('podman', ['logs', '--tail', '40', name], { encoding: 'utf8' });
        return `${logs.stdout ?? ''}${logs.stderr ?? ''}`;
      },
      stop,
    };
  } catch (err) {
    stop();
    throw err;
  }
}
