/**
 * The manifest of the XMPP backend.
 *
 * Pure data in its own file: the registry reads it BEFORE it constructs the backend.
 */

import { type BackendManifest, PLUGIN_API_VERSION } from '@curlew/protocol';

export const XMPP_MANIFEST: BackendManifest = {
  name: 'xmpp',
  displayName: 'XMPP / Jabber (server archive via MAM)',
  pluginApi: PLUGIN_API_VERSION,
  // What the NETWORK can do. The frontends read these to show or hide a feature; curlew only
  // reads, so none of this is a promise that curlew can SEND it.
  capabilities: {
    // Last message correction (XEP-0308): applied to the stored message.
    edits: true,
    // Message reactions (XEP-0444), received always; sent per JID only when the peer advertises it
    // (1:1 chats without OMEMO), see `narrowXmppThread`.
    reactions: true,
    // Sent too, per JID and only when the peer advertises it: a correction (XEP-0308) and a
    // retraction (XEP-0424), 1:1 chats without OMEMO.
    editsOwn: true,
    deletesOwn: true,
    // XMPP has `<thread/>`, but no client shows threads; claiming them would promise a view
    // nobody fills.
    threads: false,
    // Chat markers (XEP-0333) are readable where the server archives them; not reliably available.
    readReceipts: false,
    // Multi-user chats (XEP-0045), their history through the room's own archive.
    groups: true,
    // OMEMO (XEP-0384), read and sent, in rooms too (ADR 0006, ADR 0022). A peer without it gets plaintext.
    e2ee: true,
    subject: false,
    folders: false,
    // Out-of-band links (XEP-0066), which HTTP File Upload (XEP-0363) produces, and OMEMO's
    // `aesgcm://` links: `openAttachments` fetches one after a tap, and a send uploads the file
    // to the server's HTTP File Upload service and sends the link.
    attachments: true,
    // A recording goes out as the network's voice note where it has one (Ogg Opus mono, see
    // probeMediaFile), else as an audio file.
    voiceNotes: true,
    locations: true,
    attachmentsRead: true,
    // The picture in a contact's vCard (XEP-0054).
    avatars: true,
    replies: true,
  },
  // With MAM (XEP-0313) the server keeps the history: the index is rebuildable (`derived`).
  // A server WITHOUT MAM leaves nothing to read — curlew says so at connect and does not
  // fall back to offline messages, which would take them away from the user's other clients.
  syncModel: 'server-archive',
  native: false,
  addressKinds: ['jid'],
  // An open federated protocol spoken with the user's own account: nothing beyond the terms of
  // the server they chose.
  terms: null,
};
