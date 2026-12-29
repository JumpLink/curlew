/** Unified attachment reader: mail keeps its `attachments` table, chats get `message_attachments`. */

import type { AttachmentKind, MessageRef } from '@curlew/protocol';
import type { IndexDatabase } from './db.ts';
import { LOCAL_ECHO_PREFIX } from './local-echo.ts';
import { mailAttachments, type MailAttachmentInfo } from './mail-reply.ts';
import { num, str } from './row.ts';
import { storedThumbPath } from './thumbnails.ts';

/** What the index knows about one attachment; the opaque handle never leaves `@curlew/store`. */
export interface AttachmentInfo {
  /** IMAP section for mail; chat attachments have no section. */
  section?: string;
  filename: string | null;
  mimeType: string | null;
  size: number | null;
  /** Position in the message; mail uses `section` instead. */
  index: number;
  /** What the UI should show it as. */
  kind: AttachmentKind;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  /** Delta Chat sticker (`Chat-Content: sticker`): shown as a borderless picture. */
  sticker?: boolean;
  /** True when a chat attachment row has a non-empty backend handle and can be fetched. */
  fetchable: boolean;
  /** The stored thumbnail file (ADR 0017), null when none is stored or the file is gone. */
  thumbPath: string | null;
  /** The network's own blurHash, null when it sent none. */
  blurHash: string | null;
  /** The network offers a small preview to fetch (`thumb_handle`) that is not stored yet. */
  thumbFetchable: boolean;
  /** What its sender says the file shows, null when they said nothing. */
  description: string | null;
}

/**
 * The ref a message has NOW. A bubble may still name the local echo (`local:<id>`) of a message
 * just sent while the sync has replaced that row with the network's copy, so an echo that is gone
 * leads to the person's own message with the same client id. Any other ref comes back as it is.
 */
export function currentRef(db: IndexDatabase, ref: MessageRef): MessageRef {
  if (!ref.remoteId?.startsWith(LOCAL_ECHO_PREFIX)) return ref;
  const remoteIdOf = (where: string, id: string): string | null => {
    const row = db
      .prepare(
        `SELECT remote_id FROM conversation_messages WHERE backend = ? AND account_id = ? AND from_self = 1 AND ${where} = ?`,
      )
      .get(ref.backend, ref.accountId, id) as { remote_id?: unknown } | undefined;
    return str(row?.remote_id);
  };
  if (remoteIdOf('remote_id', ref.remoteId) !== null) return ref;
  const clientId = ref.remoteId.slice(LOCAL_ECHO_PREFIX.length);
  // On most networks the client id IS the remote id, and that lookup has an index.
  const remoteId = remoteIdOf('remote_id', clientId) ?? remoteIdOf('client_id', clientId);
  return remoteId === null ? ref : { ...ref, remoteId };
}

/** Load every attachment descriptor for a message; routes by `ref.backend`. */
export function loadAttachments(db: IndexDatabase, ref: MessageRef): AttachmentInfo[] {
  if (ref.backend === 'mail') {
    const mark = mailChatMark(db, ref);
    return mailAttachments(db, ref).map((a, i) => {
      const kind = kindFromMime(a.filename, a.mimeType);
      // The mark describes the message's one attachment: a voice note is audio. A sticker is an
      // image already, and the window shows it as one.
      const voice = mark?.content === 'voice' && kind === 'audio';
      return {
        section: a.section,
        filename: a.filename,
        mimeType: a.mimeType,
        size: a.size,
        index: i,
        kind: voice ? 'voice' : kind,
        width: null,
        height: null,
        durationMs: voice ? mark.durationMs : null,
        ...(mark?.content === 'sticker' && kind === 'image' ? { sticker: true } : {}),
        fetchable: false,
        thumbPath: null,
        blurHash: null,
        thumbFetchable: false,
        description: null,
      };
    });
  }
  return chatAttachments(db, ref);
}

/** Delta Chat's voice/sticker mark of a mail message; only email chats carry one. */
function mailChatMark(db: IndexDatabase, ref: MessageRef): { content: string; durationMs: number | null } | null {
  if (!ref.folder || ref.uid === undefined) return null;
  const row = db
    .prepare(
      'SELECT chat_content, chat_duration_ms FROM messages WHERE account_id = ? AND folder_path = ? AND uid = ? AND email_chat = 1',
    )
    .get(ref.accountId, ref.folder, ref.uid) as { chat_content?: unknown; chat_duration_ms?: unknown } | undefined;
  if (typeof row?.chat_content !== 'string') return null;
  return { content: row.chat_content, durationMs: num(row.chat_duration_ms) };
}

/** The opaque backend handle for one chat attachment, or null when there is none. */
export function loadAttachmentHandle(db: IndexDatabase, ref: MessageRef, index: number): string | null {
  if (ref.backend === 'mail' || !ref.remoteId) return null;
  const row = db
    .prepare(
      `SELECT a.handle FROM message_attachments a
         JOIN conversation_messages m ON m.id = a.message_id
        WHERE m.backend = ? AND m.account_id = ? AND m.remote_id = ? AND a.idx = ?`,
    )
    .get(ref.backend, ref.accountId, ref.remoteId, index) as { handle?: unknown } | undefined;
  return typeof row?.handle === 'string' ? row.handle : null;
}

function chatAttachments(db: IndexDatabase, ref: MessageRef): AttachmentInfo[] {
  if (!ref.remoteId) return [];
  const rows = db
    .prepare(
      `SELECT a.idx, a.filename, a.mime_type, a.size, a.kind, a.width, a.height, a.duration_ms, a.handle,
              a.message_id, a.thumb_handle, a.thumb_state, a.blur_hash, a.description
         FROM message_attachments a
         JOIN conversation_messages m ON m.id = a.message_id
        WHERE m.backend = ? AND m.account_id = ? AND m.remote_id = ?
        ORDER BY a.idx`,
    )
    .all(ref.backend, ref.accountId, ref.remoteId) as Array<{
      idx: unknown;
      filename: unknown;
      mime_type: unknown;
      size: unknown;
      kind: unknown;
      width: unknown;
      height: unknown;
      duration_ms: unknown;
      handle: unknown;
      message_id: unknown;
      thumb_handle: unknown;
      thumb_state: unknown;
      blur_hash: unknown;
      description: unknown;
    }>;
  return rows.map((r) => ({
    index: Number(r.idx),
    filename: str(r.filename),
    mimeType: str(r.mime_type),
    size: num(r.size),
    kind: (r.kind as AttachmentKind) ?? kindFromMime(str(r.filename), str(r.mime_type)),
    width: num(r.width),
    height: num(r.height),
    durationMs: num(r.duration_ms),
    fetchable: typeof r.handle === 'string' && r.handle !== '',
    thumbPath: storedThumbPath(String(r.message_id), Number(r.idx), r.thumb_state),
    blurHash: str(r.blur_hash),
    description: str(r.description),
    thumbFetchable:
      typeof r.thumb_handle === 'string' &&
      r.thumb_handle !== '' &&
      (r.thumb_state === null || r.thumb_state === undefined || r.thumb_state === 'failed'),
  }));
}

const EXTENSIONS: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/wav': 'wav',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'application/pdf': 'pdf',
};

/**
 * A name for an attachment the sender gave none (a voice note has none), with an extension from
 * its type so a tool that opens the file by name knows what it is.
 */
export function fallbackAttachmentName(info: Pick<AttachmentInfo, 'kind' | 'mimeType' | 'index'>): string {
  const base = info.kind === 'voice' ? 'voice-note' : info.kind === 'file' ? 'attachment' : info.kind;
  const mime = info.mimeType?.toLowerCase().split(';')[0]?.trim() ?? '';
  const extension = EXTENSIONS[mime];
  return `${base}-${info.index + 1}${extension ? `.${extension}` : ''}`;
}

function kindFromMime(filename: string | null, mimeType: string | null): AttachmentKind {
  const mime = mimeType?.toLowerCase().split(';')[0]?.trim() ?? '';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  const ext = filename?.toLowerCase().split('.').pop();
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' || ext === 'webp') return 'image';
  if (ext === 'mp4' || ext === 'webm' || ext === 'mkv' || ext === 'mov') return 'video';
  if (ext === 'mp3' || ext === 'ogg' || ext === 'opus' || ext === 'flac' || ext === 'wav') return 'audio';
  return 'file';
}

export type { MailAttachmentInfo };
