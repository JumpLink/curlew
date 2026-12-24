/**
 * Account tools — which mailboxes, address books and calendars exist.
 *
 * Every other tool is scoped by the `account_id` values this one returns, so it is the natural
 * first call. No credentials are ever part of the result.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { mcpSuccess } from '@gjsify/mcp';
import { z } from 'zod';

import { accountsList, messagingCapabilities } from '../../../core/actions/index.ts';
import { personCapabilities } from '../../../window/person-capabilities.ts';
import { mcpErrorFrom } from '../types.ts';

export function registerAccountsTools(server: McpServer): void {
  server.registerTool(
    'accounts_list',
    {
      title: 'List GNOME Online Accounts',
      description:
        'List the configured GNOME Online Accounts (GOA) and which data domains each exposes (mail/calendar/contacts/files) plus available auth mechanisms. Start here: the returned id is the account_id every other tool accepts. No credentials are returned.',
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const accounts = await accountsList();
        return mcpSuccess({ count: accounts.length, accounts });
      } catch (err) {
        return mcpErrorFrom(err);
      }
    },
  );

  server.registerTool(
    'messaging_capabilities',
    {
      title: 'Messaging Capabilities',
      description:
        'Per messaging protocol: the account ids granted for sending, the maximum message length, the supported send formats (plain, markdown), how markdown is rendered, whether long texts are split, whether files and image links are supported and the wait timeout of xmpp_wait_reply. With `conversation_id` the answer adds `person`: every network that reaches the person of that conversation (`carriers`, most trusted first, each with the account and address send_message takes and what it can do there) and, per kind of new content (`attachments`, `voiceNotes`), the protocols that carry it. `pinnedTo` names the only protocol the person may be written to on. send_message never switches the network by itself: you choose the account and address. No message text.',
      inputSchema: {
        conversation_id: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Conversation id from conversations_list: adds what its person can be sent, on every network',
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async (params) => {
      try {
        return mcpSuccess({
          ...messagingCapabilities(),
          ...(params.conversation_id === undefined
            ? {}
            : { person: personCapabilities(params.conversation_id) }),
        });
      } catch (err) {
        return mcpErrorFrom(err);
      }
    },
  );
}
