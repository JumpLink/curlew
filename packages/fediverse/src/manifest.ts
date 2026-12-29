/**
 * The manifest of the Fediverse backend.
 *
 * Pure data in its own file: the registry reads it BEFORE it constructs the backend.
 */

import { type BackendManifest, PLUGIN_API_VERSION } from '@curlew/protocol';

export const FEDIVERSE_MANIFEST: BackendManifest = {
  name: 'fediverse',
  displayName: 'Fediverse (direct messages over the Mastodon API)',
  pluginApi: PLUGIN_API_VERSION,
  capabilities: {
    edits: true,
    // A favourite, shown as a heart: the API has no other reaction (ADR 0029 §7).
    reactions: true,
    // Curlew only reads so far.
    editsOwn: false,
    deletesOwn: false,
    attachments: false,
    replies: false,
    threads: false,
    readReceipts: false,
    // Several people mentioned in one direct status (ADR 0029 §3).
    groups: true,
    // Never: the operators of the servers involved can read a direct status.
    e2ee: false,
    subject: false,
    folders: false,
    attachmentsRead: true,
    avatars: true,
  },
  syncModel: 'server-archive',
  native: false,
  addressKinds: ['fediverse'],
  // An open federated protocol spoken with the person's own account.
  terms: null,
};
