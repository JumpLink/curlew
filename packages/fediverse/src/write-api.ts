/**
 * The requests that change something on the server. Apart from `api.ts` on purpose: a sync is only ever
 * handed a `FediverseApi`, and this one is made in `openSender`, behind a permit (ADR 0004 §5).
 */

import { randomUUID } from 'node:crypto';
import { type ApiAccount, type ApiConnection, type ApiMedia, type ApiStatus, call } from './api.ts';

/** What the server says about the size of a status. Where it says nothing, Mastodon's defaults. */
export interface ServerLimits {
  characters: number;
  /** Every link counts as this many characters. */
  link: number;
  files: number;
  imageBytes: number | null;
  mediaBytes: number | null;
  /** How long the description of one file may be. */
  description: number;
  /** The file types it takes, or null when it does not say. */
  types: readonly string[] | null;
}

export interface StatusText {
  text: string;
  mediaIds: readonly string[];
  /** The content warning, on an edit of a status that has one. */
  warning?: string;
}

export interface UploadFile {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
  /** What the file shows, for people who cannot see it. */
  description?: string;
}

export interface FediverseWriteApi {
  limits(): Promise<ServerLimits>;
  /** Accounts by a handle, asking its own server when this one does not know it yet. */
  search(handle: string): Promise<ApiAccount[]>;
  /** Upload one file; the id to attach it with, once the server has processed it. */
  upload(file: UploadFile): Promise<string>;
  /** Write one direct status. There is no parameter for any other visibility. */
  post(status: StatusText & { inReplyTo: string | null; key: string }): Promise<ApiStatus>;
  edit(id: string, status: StatusText): Promise<ApiStatus>;
  remove(id: string): Promise<void>;
  favourite(id: string, on: boolean): Promise<void>;
  markRead(conversationId: string): Promise<void>;
}

/** A file may be 40 MB and the network a phone's. */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

/** How long a server may convert a video before curlew gives up on it. */
const PROCESSING_MS = 3 * 60_000;
const POLL_MS = 1500;

const positive = (value: unknown): number | null => (typeof value === 'number' && value > 0 ? value : null);

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (value !== null && typeof value === 'object' ? (value as Fields) : {});

/**
 * One file as a form. By hand: `FormData` writes every line break as CR LF, so a description could come out
 * longer than it was counted, and past the server's limit.
 */
export function multipart({ bytes, filename, contentType, description }: UploadFile): { body: Uint8Array<ArrayBuffer>; type: string } {
  const boundary = `curlew-${randomUUID()}`;
  // The name goes into a quoted header value; the escapes are those of the HTML form encoding.
  const name = filename.replace(/["\r\n]/g, (c) => ({ '"': '%22', '\r': '%0D', '\n': '%0A' })[c]!);
  const words =
    description === undefined
      ? ''
      : `--${boundary}\r\nContent-Disposition: form-data; name="description"\r\n\r\n${description}\r\n`;
  const head = Buffer.from(
    `${words}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${contentType}\r\n\r\n`,
  );
  const body = Buffer.concat([head, bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { body: new Uint8Array(body), type: `multipart/form-data; boundary=${boundary}` };
}

export function createFediverseWriteApi(connection: ApiConnection): FediverseWriteApi {
  const id = encodeURIComponent;
  const json = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(connection, path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const act = async (method: string, path: string, none?: readonly number[]): Promise<void> => {
    await (await call(connection, path, { method, none }))?.body?.cancel().catch(() => {});
  };
  const media = async (response: Response | null): Promise<ApiMedia> => (await response?.json()) as ApiMedia;

  return {
    async limits() {
      const response = await call(connection, '/api/v2/instance', { method: 'GET', none: [404] });
      const configuration = fields(fields(await response?.json()).configuration);
      const statuses = fields(configuration.statuses);
      const attachments = fields(configuration.media_attachments);
      const types = attachments.supported_mime_types;
      return {
        characters: positive(statuses.max_characters) ?? 500,
        link: positive(statuses.characters_reserved_per_url) ?? 23,
        files: positive(statuses.max_media_attachments) ?? 4,
        imageBytes: positive(attachments.image_size_limit),
        mediaBytes: positive(attachments.video_size_limit),
        description: positive(attachments.description_limit) ?? 1500,
        types: Array.isArray(types) && types.length > 0 ? types.map(String) : null,
      };
    },
    async search(handle) {
      const path = `/api/v2/search?type=accounts&resolve=true&limit=5&q=${id(handle)}`;
      const found = fields(await (await call(connection, path, { method: 'GET' }))?.json()).accounts;
      return Array.isArray(found) ? (found as ApiAccount[]) : [];
    },
    async upload(upload) {
      const { body, type } = multipart(upload);
      const init = { method: 'POST', headers: { 'Content-Type': type }, body, timeoutMs: UPLOAD_TIMEOUT_MS };
      let file = await media(await call(connection, '/api/v2/media', init));
      // Without an address the server is still converting it, and refuses a status that names it.
      for (let waited = 0; !file.url && waited < PROCESSING_MS; waited += POLL_MS) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        file = await media(await call(connection, `/api/v1/media/${id(file.id)}`, { method: 'GET' }));
      }
      return file.id;
    },
    async post({ text, mediaIds, inReplyTo, key }) {
      const response = await json(
        'POST',
        '/api/v1/statuses',
        {
          status: text,
          visibility: 'direct',
          media_ids: mediaIds,
          ...(inReplyTo === null ? {} : { in_reply_to_id: inReplyTo }),
        },
        // Mastodon answers a repeated key with the first status; GoToSocial ignores it.
        { 'Idempotency-Key': key },
      );
      return (await response!.json()) as ApiStatus;
    },
    async edit(statusId, { text, mediaIds, warning }) {
      // An edit that does not name the files drops them.
      const response = await json('PUT', `/api/v1/statuses/${id(statusId)}`, {
        status: text,
        media_ids: mediaIds,
        spoiler_text: warning ?? '',
        ...(warning ? { sensitive: true } : {}),
      });
      return (await response!.json()) as ApiStatus;
    },
    remove: (statusId) => act('DELETE', `/api/v1/statuses/${id(statusId)}`, [404, 410]),
    favourite: (statusId, on) => act('POST', `/api/v1/statuses/${id(statusId)}/${on ? 'favourite' : 'unfavourite'}`),
    markRead: (conversationId) => act('POST', `/api/v1/conversations/${id(conversationId)}/read`, [404]),
  };
}
