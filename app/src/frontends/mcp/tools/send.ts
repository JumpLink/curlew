/**
 * `send_message` — the send tool (ADR 0004 §3/§4, ADR 0008).
 *
 * Registered outside the grant gate and always served: access is per account and contact (ADR 0009).
 * `message_react` is its sibling: a reaction is a write into the chat, so it goes through the same
 * access decision (`reactAsAgent`).
 *
 * `sendAsAgent` is the decision on every call — a rule, an address the backend recognises as the
 * person's own, or the daemon's prompt — so the CLI and this tool cannot drift.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mcpSuccess } from '@gjsify/mcp';
import { z } from 'zod';

import { sendAsAgent } from '../../../core/actions/index.ts';
import { reactAsAgent } from '../../../core/actions/react.ts';
import { MESSAGE_FORMATS } from '../../../core/markdown.ts';
import { mcpErrorFrom } from '../types.ts';

/** `send` is the seam the tests use to hand the action an injected backend; the server passes none. */
export function registerSendTools(
  server: McpServer,
  send: typeof sendAsAgent = sendAsAgent,
  react: typeof reactAsAgent = reactAsAgent,
): void {
  server.registerTool(
    'send_message',
    {
      title: 'Send a Message',
      description:
        "Send one plain-text message from an account. The account picks the backend (mail, XMPP, Telegram, Matrix, Signal, WhatsApp, Fediverse, SMS). Allowed without asking only to the person's own address (note to self) and where config.agentAccess has a rule allowing `write` for that account/address; a `deny` rule refuses, and otherwise the person is asked through a notification from `curlew daemon` (up to 2 minutes; no daemon or no answer = refused). `subject` is mail only. `attachments`: absolute paths of regular files (a symlink is followed once and its target must be a regular file), at most 10 files, sent under the file's base name. Mail, Telegram, Matrix, XMPP, Signal, WhatsApp and the Fediverse (pictures, audio and video only) take them (mail: 20 MB each and 25 MB in total; the chat backends have their own limits, and each file goes out as its own message; on WhatsApp a text up to 1024 characters becomes the caption of the first file, 64 MB per file). A send of files (mail and chats alike) is ALWAYS put to the person, even where a rule allows the write, except to the account's own address or where the person switched on config.agentAccess.sendFilesUnasked; the prompt lists the file names, never the paths. For XMPP, `format` is `plain` (default: text sent exactly as given, max 8000 characters) or `markdown` (rendered as XEP-0393 message styling, a line that is only `![alt](https://…)` becomes its own image message, and texts over 7000 characters are split into several messages; the result then has `parts` and `originIds`, and `originId` is the first message), and an image is `image_url` (https only): it goes out as its own message after the text, body = the URL plus an XEP-0066 `jabber:x:oob` reference, so Conversations, Gajim and Monocles show it inline; it is not uploaded or fetched by curlew. For XMPP the answer carries `conversationId`, `sentAt` and `originId` (the stanza id and XEP-0359 origin-id, which a reply references in `replyToId` of xmpp_wait_reply): to wait for the reply, poll conversations_get with id=conversationId, since=sentAt, incoming_only=true, include_bodies=true while `curlew daemon` runs. For Telegram `to` is the chat's id as conversations_list shows it (the user id of a direct chat, the negative id of a group), the text is sent exactly as given (plain only, max 4096 characters, refused rather than split, no image). For Matrix `to` is the room id as conversations_list shows it (`!abc:example.org`), the text is sent exactly as given (plain only, max 32000 bytes of UTF-8, refused rather than split, no image), and a room with end-to-end encryption needs a running `curlew daemon`, which encrypts the message; without it the send is refused, never sent in the clear. For Signal `to` is the recipient's ACI as conversations_list shows a direct chat's id (a phone number is not an address here), or `group:<id>` for a group, which needs a rule naming that group, the text is sent exactly as given (plain only, max 2048 bytes of UTF-8, refused rather than split, no image_url; files per `attachments`), and the own account id sends a note to self. While `curlew daemon` holds the account, the daemon sends the message on its open connection. A `sendWarning` in the answer means the message reached the recipient but the user's own other devices may not show it. For WhatsApp `to` is the chat's id as conversations_list shows a direct chat (`<lid>@lid` or `<phone>@s.whatsapp.net`); a group is `<id>@g.us` and needs a grant naming that group; a bare phone number, an id with a device suffix (`…:3@…`) and a broadcast are refused; in a group only your own messages can be replied to or reacted to. The text is sent exactly as given (plain only, max 65536 bytes of UTF-8, refused rather than split, no image; files per `attachments`), and the own account's JID sends a note to self. While `curlew daemon` holds the account, the daemon sends the message on its open connection. A `sendWarning` here means the message left curlew but WhatsApp did not acknowledge it in time. For the Fediverse `to` is the chat's id as conversations_list shows it (`@ben@example.org`, or the sorted names of a group joined by commas); the message is a direct one, never public and never end-to-end encrypted. An @name in the text is an address, so a text naming somebody outside the chat is refused, as is one longer than the server allows (often 500 characters). For mail only `sentAt` and the message id are meaningful. See messaging_capabilities. On XMPP the message is encrypted with OMEMO when the peer has OMEMO devices, and then never falls back to plaintext: a send that cannot be encrypted is refused. A peer without OMEMO gets plaintext, unless the account requires encryption for them.",
      inputSchema: {
        account: z.string().min(1).describe('Account id from accounts_list, exactly as the rule spells it'),
        to: z.string().min(1).describe('Address, spelled exactly as in the rule'),
        text: z
          .string()
          .min(1)
          .optional()
          .describe('The message (Markdown when format is markdown). Required unless image_url is given'),
        subject: z.string().min(1).optional().describe('Mail only: the subject line'),
        image_url: z
          .string()
          .min(1)
          .optional()
          .describe('XMPP only: https URL of one image, sent as its own message after the text'),
        attachments: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe(
            'Absolute paths of files to send (regular files, max 10); not SMS. To a chat the person is always asked first',
          ),
        format: z
          .enum(MESSAGE_FORMATS)
          .optional()
          .describe('XMPP: plain (default) or markdown (rendered per protocol, long texts split)'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async (params) => {
      try {
        return mcpSuccess(
          await send({
            accountId: params.account,
            to: params.to,
            text: params.text,
            subject: params.subject,
            imageUrl: params.image_url,
            attachments: params.attachments,
            format: params.format,
            frontend: 'mcp',
          }),
        );
      } catch (err) {
        return mcpErrorFrom(err);
      }
    },
  );

  server.registerTool(
    'message_react',
    {
      title: 'React to a Chat Message',
      description:
        "Put an emoji reaction on one chat message (Signal, Telegram, WhatsApp, Matrix, XMPP; in the Fediverse only ❤️), or take your own reaction back by omitting `emoji`. A reaction is a write into the chat, so it follows the same access rules as send_message: allowed without asking only in the person's own chat and where config.agentAccess has a rule allowing `write` for that account/chat; a `deny` rule refuses, and otherwise the person is asked through a notification from `curlew daemon`. The message is named by the ids conversations_get returns (conversation id and message `id`, not `ref.remoteId`); mail messages are not supported. One emoji per message: a new one replaces the previous one.",
      inputSchema: {
        conversation_id: z.string().min(1).describe('Conversation id from conversations_list'),
        message_id: z.string().min(1).describe('The message `id` from conversations_get'),
        emoji: z
          .string()
          .min(1)
          .max(32)
          .optional()
          .describe('The emoji to react with, e.g. 👍. Omit to take your reaction back'),
      },
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    async (params) => {
      try {
        return mcpSuccess(
          await react({
            conversationId: params.conversation_id,
            messageId: params.message_id,
            emoji: params.emoji ?? null,
            frontend: 'mcp',
          }),
        );
      } catch (err) {
        return mcpErrorFrom(err);
      }
    },
  );
}
