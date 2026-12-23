/**
 * The real socket: Baileys' multi-device client (WebSocket + noise handshake + libsignal +
 * the `whatsapp-rust-bridge` WASM), which runs on GJS through gjsify.
 *
 * Everything else in this package talks to `WaSocketHandle` or, behind a grant,
 * `WaSendSocketHandle`; this file is the only one that constructs Baileys, so the tests never
 * need the network.
 *
 * The RECEIVE socket (`createBaileysSocket`) is read-only, and why that holds (Baileys
 * 7.0.0-rc14, file references into its source):
 *   - No send path is reachable: `WaSocketHandle` exposes events, the pairing-code request and
 *     `end` — not `sendMessage`, `readMessages` (a granted send view has it, see `markRead`), `sendPresenceUpdate` or `chatModify` (a granted send view has it for the mute only, see `setMute`).
 *   - `markOnlineOnConnect: false`: on open, Baileys announces `unavailable` instead of
 *     `available` (Socket/chats.ts, the `connection.update` handler), so contacts never see
 *     this device online, and the phone keeps getting its notifications.
 *   - Read receipts are sent only by `readMessages` (Socket/messages-send.ts), which only a granted
 *     send view calls, and only while read receipts are switched on; the receive socket never.
 *     What Baileys does send for every delivered message is the DELIVERY receipt —
 *     type `inactive` while not online (Socket/messages-recv.ts, `handleMessage`) — the grey
 *     double tick every linked device sends, and the signal for the server to forget the
 *     message. Without it the server would re-deliver forever.
 *   - `end()` closes the socket; it never calls `logout()`, which would unlink the device.
 *   - What Baileys DOES write on every connect is protocol housekeeping the multi-device
 *     protocol requires of any linked device: it uploads fresh Signal pre-keys when the server
 *     runs low (Socket/socket.ts, `uploadPreKeys` after the digest check and the pre-key count
 *     check), resyncs the app state after the first history sync (Socket/chats.ts,
 *     `doAppStateSync` → `resyncAppState`) and clears the server's dirty bits for what it
 *     synced (`cleanDirtyBits`). None of it touches a chat's content, a message's read state or
 *     what contacts see of this device.
 *
 * The SEND view (`WaConnection.openSend`) keeps all of that and adds exactly one write,
 * `sendMessage` with a plain text — see its own comment.
 *
 * The logger is silent: Baileys logs protocol objects (keys, message nodes) at info and debug,
 * and nothing of that may reach a terminal scrollback or an MCP transcript.
 */

import { _, fmt, parseLocationText } from '@curlew/protocol';
import { Buffer } from 'node:buffer';
import { downloadContentFromMessage, makeWASocket, type GroupMetadata, type proto } from 'baileys';
import type { WaMediaDownloader, WaSendSocketHandle, WaSocketHandle } from './api.ts';
import { disconnectReason } from './api.ts';
import { knownWaVersion, resolveWaVersion } from './version.ts';
import type { SecretStoreAuthState } from './auth-state.ts';

export interface SocketOptions {
  auth: SecretStoreAuthState;
  /**
   * Ask the phone for the FULL history on linking, instead of the recent months. Only takes
   * effect when a device is linked. Off by default: a full history can be a six-digit message
   * count, and each one costs a write.
   */
  fullHistory?: boolean;
}

export type SocketFactory = (options: SocketOptions) => WaSocketHandle;

/**
 * One Baileys connection under TWO views — the shape `createBaileysConnection` returns.
 *
 * WhatsApp allows one connection per linked device, so a send that happens while the daemon
 * holds the receive lease cannot open a second socket: it has to use the daemon's. That is what
 * `openSend()` is for, and the split is what keeps the read-only guarantee intact while allowing
 * it: the receive path is handed `handle` and nothing else, and `handle` is a `WaSocketHandle`,
 * which has no way to write (`api.ts`). A send-capable view exists only where someone asked for
 * one, behind a permit.
 */
export interface WaConnection {
  /** The receive view: events, pairing code, and a real `end()` that closes the connection. */
  readonly handle: WaSocketHandle;
  /**
   * A send-capable view of the SAME connection. Its `end()` is a NO-OP: whoever opened the
   * connection owns its lifetime, and a sender that closed it would take the receive loop down
   * with it. Close the connection through `handle.end()`.
   */
  openSend(): WaSendSocketHandle;
  /**
   * A read-only view for profile pictures: one IQ get per chat on the SAME connection, nothing
   * the contact can see. Optional so a connection without it simply has no pictures.
   */
  openAvatars?(): WaAvatarView;
}

/** The one read behind profile pictures. */
export interface WaAvatarView {
  /** The URL of the small picture of `jid`, or null when it has none or hides it from us. */
  profilePictureUrl(jid: string): Promise<string | null>;
}

export type ConnectionFactory = (options: SocketOptions) => WaConnection;

/**
 * Baileys builds its own WebSocket, and for a long time it could not do so on GJS: `@gjsify/ws`
 * read a plain object in the second positional argument as `protocols` (gjsify#1809), so
 * Baileys' `origin` and headers were dropped and the handshake failed. This file used to
 * override `WebSocketClient.prototype.connect` to work around it.
 *
 * That override is gone: `@gjsify/ws` 0.53.0 normalises the arguments the way `ws` documents
 * them, measured on GJS against a real server — `new WebSocket(url, { origin, headers })`
 * reaches the wire with both, and Baileys' own `connect()` now suffices. Nothing here
 * monkey-patches a library again; a third occurrence would mean measuring, not patching.
 */

/** A logger that says nothing — see the file comment. */
function silentLogger(): Parameters<typeof makeWASocket>[0]['logger'] {
  const noop = () => {};
  const logger = {
    level: 'silent',
    child: () => logger,
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
  };
  return logger as unknown as Parameters<typeof makeWASocket>[0]['logger'];
}

/**
 * The one place Baileys' socket is constructed — for both views.
 *
 * The options are the receive options throughout; sending adds no option, only the
 * `sendMessage` call in `openSend`. The one thing the unified socket carries that a pure
 * receive socket did not is the `getMessage` callback over `outgoing`, and that map stays empty
 * until someone sends: when a recipient's device cannot decrypt a message it asks the sender to
 * send it again, and Baileys answers such a retry receipt out of this callback. It holds only
 * what THIS connection sent — curlew keeps no store of outgoing message content.
 */
export const createBaileysConnection: ConnectionFactory = ({ auth, fullHistory = false }) => {
  /** What this connection sent, for a retry receipt — keyed by the message id Baileys generated. */
  const outgoing = new Map<string, proto.IMessage>();
  /**
   * Group metadata (participants) for the sender-key fan-out of a group send, kept current from
   * `groups.upsert` / `groups.update`. A membership change drops the entry, so Baileys fetches
   * the list again instead of encrypting for people who left (ADR 0023).
   */
  const groups = new Map<string, GroupMetadata>();
  // Without the live version WhatsApp answers an old Baileys with 405 (see `version.ts`); callers
  // `await resolveWaVersion()` first, so this read is the cached value.
  const version = knownWaVersion();
  const sock = makeWASocket({
    auth: auth.state,
    ...(version ? { version } : {}),
    logger: silentLogger(),
    markOnlineOnConnect: false,
    syncFullHistory: fullHistory,
    // Keep every history chunk the phone sends: Baileys' default drops the FULL one, and a
    // dropped chunk is gone — the phone does not send it twice.
    shouldSyncHistoryMessage: () => true,
    getMessage: async (key) => (key.id ? outgoing.get(key.id) : undefined),
    cachedGroupMetadata: async (jid) => groups.get(jid),
  });
  sock.ev.on('groups.upsert', (list) => {
    for (const group of list) groups.set(group.id, group);
  });
  sock.ev.on('groups.update', (list) => {
    for (const update of list) {
      const known = update.id ? groups.get(update.id) : undefined;
      if (update.id && known) groups.set(update.id, { ...known, ...update, id: update.id });
    }
  });
  sock.ev.on('group-participants.update', ({ id }) => groups.delete(id));
  /** The member list of a group about to be written to: fetched once, then kept current by the events above. */
  const warmGroup = async (jid: string) => {
    if (!jid.endsWith('@g.us') || groups.has(jid)) return;
    groups.set(jid, await sock.groupMetadata(jid));
  };
  sock.ev.on('creds.update', () => auth.saveCreds());

  // WhatsApp keeps its pin limit on the client, so the one to refuse a fourth pin is us: the chats
  // this connection has seen pinned, from the history and every later change.
  const pinnedJids = new Set<string>();
  const trackPins = (chats: ReadonlyArray<{ id?: string | null; pinned?: number | null }>) => {
    for (const chat of chats) {
      if (!chat.id || chat.pinned === undefined) continue;
      if (chat.pinned) pinnedJids.add(chat.id);
      else pinnedJids.delete(chat.id);
    }
  };
  sock.ev.on('chats.upsert', trackPins);
  sock.ev.on('chats.update', trackPins);
  sock.ev.on('messaging-history.set', ({ chats }) => trackPins(chats));

  // Tracked for `openSend().ready()`: Baileys' `sendNode` throws `Connection Closed` while the
  // WebSocket is not open, so a send waits for `connection: 'open'` instead of racing it. Watched
  // from the moment the connection exists, because a send view may be opened long after.
  let markOpen = () => {};
  let markFailed = (_error: Error) => {};
  const opened = new Promise<void>((resolve, reject) => {
    markOpen = resolve;
    markFailed = reject;
  });
  // Nothing awaits this before the first send, and an unawaited rejection is a process warning
  // on Node and a console message on GJS. `ready()` is where it is reported.
  opened.catch(() => {});
  let closed: Error | null = null;
  sock.ev.on('connection.update', (update) => {
    if (update.connection === 'open') {
      markOpen();
      return;
    }
    if (update.connection !== 'close') return;
    closed ??= new Error(
      fmt(_('the WhatsApp connection closed: {reason}'), { reason: disconnectReason(update) }),
    );
    markFailed(closed);
  });

  const handle: WaSocketHandle = {
    ev: sock.ev as unknown as WaSocketHandle['ev'],
    requestPairingCode: (phoneNumber) => sock.requestPairingCode(phoneNumber),
    end: () => {
      // Hand over what Baileys still buffers BEFORE closing: `end()` destroys the buffer, and
      // the messages in it were already acknowledged — the server will not send them again.
      sock.ev.flush();
      // Closing an already dead socket may reject; there is nothing left to clean up.
      void sock.end(undefined).catch(() => {});
    },
  };

  return {
    handle,
    openAvatars: () => ({
      profilePictureUrl: async (jid) => {
        try {
          return (await sock.profilePictureUrl(jid, 'preview', 15_000)) ?? null;
        } catch (error) {
          // The server answers an error for "no picture" (404) and "hidden from you" (401, 403); the
          // query rejects with the error's own text, so that is what tells them from a timeout.
          const status = (error as { output?: { statusCode?: number } })?.output?.statusCode;
          const text = error instanceof Error ? error.message : '';
          if (
            status === 401 ||
            status === 403 ||
            status === 404 ||
            ['not-authorized', 'forbidden', 'item-not-found'].includes(text)
          ) {
            return null;
          }
          throw error;
        }
      },
    }),
    openSend: () => ({
      ev: sock.ev as unknown as WaSendSocketHandle['ev'],
      ready: async () => {
        await opened;
        // Opened and then dropped: `opened` is already resolved, so only this reports it.
        if (closed) throw closed;
      },
      sendText: async (jid, text, quote) => {
        await warmGroup(jid);
        // `linkPreview: null`. `generateWAMessageContent` calls `generateLinkPreviewIfRequired`
        // only when the field is `undefined`, and that would fetch a URL found in the message
        // text over plain HTTP from this machine. `null` is the documented way to say no preview.
        const place = parseLocationText(text);
        const sent = await sock.sendMessage(
          jid,
          place
            ? { location: { degreesLatitude: place.latitude, degreesLongitude: place.longitude } }
            : { text, linkPreview: null },
          quote
            ? {
                quoted: {
                  key: { remoteJid: jid, fromMe: quote.fromMe, id: quote.id },
                  message: { conversation: quote.text },
                },
              }
            : undefined,
        );
        if (!sent) throw new Error(_('WhatsApp did not take the message — nothing was sent'));
        if (sent.key.id && sent.message) outgoing.set(sent.key.id, sent.message);
        return sent;
      },
      sendFile: async (jid, file) => {
        await warmGroup(jid);
        // Pictures and videos go as such, everything else as a document that keeps its name.
        // `linkPreview: null` as for a text: a caption with a URL must not fetch it from here.
        const bytes = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength);
        const caption = file.caption === undefined ? {} : { caption: file.caption };
        // Dimensions and duration are passed when known; Baileys measures only what is missing,
        // and the thumbnail only when an image library is installed (it logs and goes on if not).
        const size = file.width && file.height ? { width: file.width, height: file.height } : {};
        const secs = file.seconds === undefined ? {} : { seconds: file.seconds };
        const content =
          file.mimeType === 'image/jpeg' || file.mimeType === 'image/png'
            ? { image: bytes, mimetype: file.mimeType, ...size, ...caption }
            : file.mimeType === 'video/mp4'
              ? { video: bytes, mimetype: file.mimeType, ...size, ...secs, ...caption }
              : file.voice === true
                ? { audio: bytes, mimetype: 'audio/ogg; codecs=opus', ptt: true, ...secs }
                : file.mimeType.startsWith('audio/')
                  ? { audio: bytes, mimetype: file.mimeType, ...secs }
                  : {
                  document: bytes,
                  mimetype: file.mimeType,
                  fileName: file.fileName,
                  ...caption,
                };
        const sent = await sock.sendMessage(jid, { ...content, linkPreview: null });
        if (!sent) throw new Error(_('WhatsApp did not take the message — nothing was sent'));
        if (sent.key.id && sent.message) outgoing.set(sent.key.id, sent.message);
        return sent;
      },
      sendReaction: async (jid, reaction) => {
        const sent = await sock.sendMessage(jid, {
          react: { text: reaction.emoji, key: { remoteJid: jid, fromMe: reaction.fromMe, id: reaction.id } },
        });
        if (!sent) throw new Error(_('WhatsApp did not take the reaction — nothing was sent'));
        return sent;
      },
      editMessage: async (jid, id, text) => {
        // `linkPreview: null` as for a text: an edited URL must not fetch a preview from here.
        const sent = await sock.sendMessage(jid, {
          text,
          edit: { remoteJid: jid, fromMe: true, id },
          linkPreview: null,
        });
        if (!sent) throw new Error(_('WhatsApp did not take the edit — nothing was sent'));
        return sent;
      },
      deleteMessage: async (jid, id) => {
        const sent = await sock.sendMessage(jid, { delete: { remoteJid: jid, fromMe: true, id } });
        if (!sent) throw new Error(_('WhatsApp did not take the deletion — nothing was sent'));
        return sent;
      },
      markRead: async (jid, id, participant) => {
        await sock.readMessages([{ remoteJid: jid, id, fromMe: false, ...(participant ? { participant } : {}) }]);
      },
      setMute: async (jid, untilMs) => {
        await sock.chatModify({ mute: untilMs === 0 ? null : untilMs }, jid);
      },
      setPin: async (jid, pinned) => {
        await sock.chatModify({ pin: pinned }, jid);
        if (pinned) pinnedJids.add(jid);
        else pinnedJids.delete(jid);
      },
      pinnedJids: () => [...pinnedJids],
      // See `WaConnection.openSend`: the connection's owner closes it, never a send view.
      end: () => {},
    }),
  };
};

/** The receive view of a fresh connection — a handle with no way to write, and nothing else. */
export const createBaileysSocket: SocketFactory = (options) => createBaileysConnection(options).handle;

/**
 * Fetch and decrypt one media file from WhatsApp's CDN (Baileys' `downloadContentFromMessage`).
 * Plain HTTPS plus AES-CBC with the key from the message: no socket, no auth state.
 */
export const baileysMediaDownloader: WaMediaDownloader = ({ type, mediaKey, directPath, url }) =>
  downloadContentFromMessage({ mediaKey, directPath, url }, type);

export type SendSocketFactory = (options: SocketOptions) => WaSendSocketHandle;

/**
 * A connection of its OWN that may send — what `WhatsAppBackend.openSender` builds when no
 * daemon holds the device, and only behind a `whatsapp.send` grant (ADR 0004).
 *
 * It is the send view of a fresh connection plus a real `end()`, because here the sender IS the
 * connection's owner. A send is not the place to ask the phone for history, so `fullHistory` is
 * off; what the server hands over anyway is kept (the send path journals it, `send.ts`).
 */
export const createBaileysSendSocket: SendSocketFactory = (options) => {
  const connection = createBaileysConnection({ ...options, fullHistory: false });
  return {
    ...connection.openSend(),
    // Hand over what Baileys still buffers before closing — this connection is handed the
    // offline queue too, and those messages were already acknowledged.
    end: () => connection.handle.end(),
  };
};

/**
 * A credential-free network check: open a socket for a fresh, unlinked device and wait for the
 * first QR code — which proves the WebSocket, the noise handshake, protobuf and the WASM bridge
 * work on this runtime — then close. Nothing is linked; the QR code is never shown or returned.
 */
export async function probeQr(
  auth: SecretStoreAuthState,
  timeoutMs = 60_000,
  createSocket: SocketFactory = createBaileysSocket,
): Promise<{ ms: number; qrLength: number }> {
  if (createSocket === createBaileysSocket) await resolveWaVersion();
  const started = Date.now();
  const sock = createSocket({ auth });
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no QR code within ${timeoutMs} ms`)), timeoutMs);
      sock.ev.on('connection.update', (update) => {
        if (update.qr) {
          clearTimeout(timer);
          resolve({ ms: Date.now() - started, qrLength: update.qr.length });
        } else if (update.connection === 'close') {
          clearTimeout(timer);
          reject(new Error('the connection closed before a QR code arrived'));
        }
      });
    });
  } finally {
    sock.end();
    auth.flush();
  }
}
