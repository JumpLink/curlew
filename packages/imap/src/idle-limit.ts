/**
 * How long a mail connection may stay silent while somebody waits for it. A phone that leaves the
 * WLAN never hears that its connection is gone: without a limit the read waits for good, and with
 * it the whole pull sync, so no mail arrives until the daemon starts again.
 *
 * The limit is on silence, not on the length of a transfer: every byte starts it anew. It holds for
 * connecting, the TLS handshake, reading and writing.
 */

/** IMAP. Long enough for a server that searches a large mailbox before it answers. */
export const IMAP_IDLE_LIMIT_MS = 120_000;

/** SMTP. RFC 5321 §4.5.3.2 gives the server ten minutes to confirm a message after its last byte. */
export const SMTP_IDLE_LIMIT_MS = 600_000;
