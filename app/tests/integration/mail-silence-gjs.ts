/**
 * The mail transport on Gio against a TLS server that greets and then says nothing, which is what a
 * phone sees after it left the WLAN. Without a limit the read waited for good and the pull sync with
 * it. Runs alone because it needs GJS and a listening socket: `gjsify run test:mail-silence`.
 */

import { join } from 'node:path';

import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

import { openEndpointStream } from '../../../packages/imap/src/transport.gjs.ts';

const fixture = (name: string) => join(process.cwd(), 'tests/fixtures/tls', name);
const certificate = Gio.TlsCertificate.new_from_files(fixture('server.pem'), fixture('server.key'));
const [, pem] = GLib.file_get_contents(fixture('ca.pem'));
const ca = new TextDecoder().decode(pem);

const listener = new Gio.SocketListener();
const port = listener.add_any_inet_port(null);
/** Held so that no connection is closed by the garbage collector: the server is silent, not gone. */
const held: Gio.IOStream[] = [];
let encrypt = true;
const accept = (): void => {
  listener.accept_async(null, (_source, result) => {
    const [plain] = listener.accept_finish(result);
    held.push(plain);
    if (encrypt) {
      const secure = Gio.TlsServerConnection.new(plain, certificate) as unknown as Gio.TlsConnection;
      held.push(secure);
      const greeting = new TextEncoder().encode('* OK test\r\n');
      secure.get_output_stream().write_bytes_async(new GLib.Bytes(greeting), 0, null, null);
    }
    accept();
  });
};
accept();

const failed: string[] = [];
const check = (name: string, ok: boolean, detail: string): void => {
  console.log(`${ok ? 'ok' : 'FAILED'}  ${name} (${detail})`);
  if (!ok) failed.push(name);
};
const timed = async (run: () => Promise<unknown>): Promise<{ error: unknown; ms: number }> => {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const never = new Promise((resolve) => (timer = setTimeout(resolve, 8_000)));
  const error = await Promise.race([run().then(() => null), never.then(() => 'still waiting')]).catch(
    (e) => e,
  );
  clearTimeout(timer);
  return { error, ms: Date.now() - start };
};
const isTimeout = (error: unknown): boolean =>
  error instanceof GLib.Error && error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.TIMED_OUT);

const endpoint = { host: 'localhost', port, tls: 'implicit', ca } as const;
const stream = await openEndpointStream(endpoint, { idleMs: 2_000 });
const greeting = new TextDecoder().decode(await stream.read(100));
check('greeting over TLS', greeting === '* OK test\r\n', JSON.stringify(greeting));
const read = await timed(() => stream.read(100));
check('a read ends when the server is silent', isTimeout(read.error), `${read.ms} ms, ${String(read.error)}`);
const write = await timed(() => stream.write(new TextEncoder().encode('a1 LOGOUT\r\n')));
check('what follows fails at once', isTimeout(write.error) && write.ms < 500, `${write.ms} ms`);
await stream.close();

encrypt = false;
const shake = await timed(() => openEndpointStream(endpoint, { idleMs: 2_000 }));
check('a handshake without an answer ends', isTimeout(shake.error), `${shake.ms} ms, ${String(shake.error)}`);

process.exit(failed.length === 0 ? 0 : 1);
