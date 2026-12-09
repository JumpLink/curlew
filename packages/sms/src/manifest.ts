/**
 * The manifest of the SMS backend. Pure data in its own file, like every other backend's.
 */

import { type BackendManifest, PLUGIN_API_VERSION } from '@curlew/protocol';

export const SMS_ACCOUNT_ID = 'modem';

export const SMS_MANIFEST: BackendManifest = {
  name: 'sms',
  displayName: 'SMS (ModemManager)',
  pluginApi: PLUGIN_API_VERSION,
  capabilities: {
    edits: false,
    reactions: false,
    editsOwn: false,
    deletesOwn: false,
    threads: false,
    readReceipts: false,
    groups: false,
    // SMS is plaintext on the air.
    e2ee: false,
    subject: false,
    folders: false,
    attachments: false,
    attachmentsRead: false,
    replies: false,
  },
  // The modem keeps no archive for us: a message is deleted from it once the index has it, so
  // what curlew stores is the only copy (`state`).
  syncModel: 'delivery-only',
  native: false,
  addressKinds: ['phone'],
  // ModemManager has no per-account state a send could clobber.
  terms: null,
};
