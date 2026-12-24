/**
 * IMAP transport on Gio: the TLS socket behind the `ByteStream` port (GJS-only).
 *
 * The one place in this package that touches Gio streams. Everything above it — the reader, the
 * client, the backend's command sequencing — sees `ByteStream` only (ADR 0018), so a platform
 * whose Gio has no TLS backend supplies another opener and nothing else changes.
 */

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';

import {
  type ByteStream,
  GnomeError,
  type MailEndpoint,
  type MailTarget,
  type UpgradableByteStream,
} from '@curlew/protocol';
import { IMAP_IDLE_LIMIT_MS, SMTP_IDLE_LIMIT_MS } from './idle-limit.ts';

// Promisify the Gio async I/O we use (callback-only in @girs).
Gio._promisify(Gio.SocketClient.prototype, 'connect_to_host_async', 'connect_to_host_finish');
Gio._promisify(Gio.OutputStream.prototype, 'write_all_async', 'write_all_finish');
Gio._promisify(Gio.InputStream.prototype, 'read_bytes_async', 'read_bytes_finish');
Gio._promisify(Gio.TlsConnection.prototype, 'handshake_async', 'handshake_finish');

class GioByteStream implements UpgradableByteStream {
  private conn: Gio.IOStream;
  private input: Gio.InputStream;
  private output: Gio.OutputStream;
  private encrypted: boolean;
  private failure: unknown = null;
  private readonly host: string;
  private readonly port: number;
  private readonly ca: string | undefined;

  constructor(conn: Gio.IOStream, encrypted: boolean, host = '', port = 0, ca?: string) {
    this.conn = conn;
    this.input = conn.get_input_stream();
    this.output = conn.get_output_stream();
    this.encrypted = encrypted;
    this.host = host;
    this.port = port;
    this.ca = ca;
  }

  /** STARTTLS: wrap the open connection in a client TLS connection and handshake, in place. */
  async upgradeTls(): Promise<void> {
    if (this.encrypted) throw new GnomeError('stream is already encrypted');
    const secure = Gio.TlsClientConnection.new(this.conn, Gio.NetworkAddress.new(this.host, this.port));
    const anchor = this.ca === undefined ? null : trustAnchor(this.ca);
    if (anchor) secure.set_database(anchor.database);
    try {
      // Off the prototype on purpose: the connection object of glib-networking is a DtlsConnection
      // too, and `secure.handshake_async` resolves to that interface's method, which is not promisified.
      await Gio.TlsConnection.prototype.handshake_async.call(secure, GLib.PRIORITY_DEFAULT, null);
    } finally {
      if (anchor) GLib.unlink(anchor.path);
    }
    this.conn = secure;
    this.input = secure.get_input_stream();
    this.output = secure.get_output_stream();
    this.encrypted = true;
  }

  /** A failed connection stays failed: the LOGOUT after a timeout must not wait for a second one. */
  private async settle<T>(operation: Promise<T>): Promise<T> {
    try {
      return await operation;
    } catch (err) {
      this.failure = err;
      throw err;
    }
  }

  async read(max: number): Promise<Uint8Array> {
    if (this.failure !== null) throw this.failure;
    const bytes = await this.settle(this.input.read_bytes_async(max, GLib.PRIORITY_DEFAULT, null));
    return bytes.toArray();
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.failure !== null) throw this.failure;
    await this.settle(this.output.write_all_async(bytes, GLib.PRIORITY_DEFAULT, null));
  }

  async close(): Promise<void> {
    try {
      this.conn.close(null);
    } catch {
      // ignore — the peer may be gone already, and a second close reports "already closed"
    }
  }
}

/** A socket client whose connections fail after `idleMs` of silence; Gio counts in whole seconds. */
function clientWithLimit(idleMs: number): Gio.SocketClient {
  const client = new Gio.SocketClient();
  client.set_timeout(Math.max(1, Math.ceil(idleMs / 1000)));
  return client;
}

/** Open a TLS connection to the target's IMAP port. `idleMs` is short only in tests. */
export async function openTlsStream(
  target: MailTarget,
  { idleMs = IMAP_IDLE_LIMIT_MS }: { idleMs?: number } = {},
): Promise<ByteStream> {
  if (!target.implicitTls) {
    throw new GnomeError(
      `account ${target.accountId} uses STARTTLS (port ${target.port}); only implicit TLS (993) is supported currently`,
    );
  }
  const socketClient = clientWithLimit(idleMs);
  socketClient.set_tls(true);
  return new GioByteStream(await socketClient.connect_to_host_async(target.host, target.port, null), true);
}

/**
 * A trust database holding only the PEM in `ca`: the connection trusts that anchor and nothing
 * else, as `tls.ca` does on Node. Gio reads a file database from a path, so the PEM goes to a
 * private temp file. The caller deletes it after the handshake: GnuTLS reads it again there.
 */
function trustAnchor(ca: string): { database: Gio.TlsDatabase; path: string } {
  const [fd, path] = GLib.file_open_tmp('curlew-ca-XXXXXX.pem');
  try {
    GLib.file_set_contents(path, new TextEncoder().encode(ca));
    return { database: Gio.TlsFileDatabase.new(path), path };
  } catch (err) {
    GLib.unlink(path);
    throw err;
  } finally {
    GLib.close(fd);
  }
}

/**
 * Open a connection to an endpoint: TLS from the first byte, or plain and upgradable (SMTP).
 * With `ca` the TLS handshake is ours (plain connect, then the same upgrade STARTTLS uses), so
 * the trust anchor can be set on the connection before it runs.
 */
export async function openEndpointStream(
  endpoint: MailEndpoint,
  { idleMs = SMTP_IDLE_LIMIT_MS }: { idleMs?: number } = {},
): Promise<UpgradableByteStream> {
  const { host, port, ca } = endpoint;
  const socketClient = clientWithLimit(idleMs);
  const implicit = endpoint.tls === 'implicit';
  if (implicit && ca === undefined) {
    socketClient.set_tls(true);
    return new GioByteStream(await socketClient.connect_to_host_async(host, port, null), true, host, port);
  }
  const stream = new GioByteStream(await socketClient.connect_to_host_async(host, port, null), false, host, port, ca);
  if (implicit) {
    try {
      await stream.upgradeTls();
    } catch (err) {
      await stream.close();
      throw err;
    }
  }
  return stream;
}
