# ADR 0031 — reading Delta Chat's encrypted messages

- **Status:** Proposed (2026-12-15). Phase 1 of [issue #145](https://github.com/JumpLink/curlew/issues/145)
  (Autocrypt key exchange, encrypted MIME, groups, verification). The rest of #145 stays open.
- **Scope:** `@curlew/protocol` (a `MessageDecryptor` port, MIME walking), a new pure package for
  OpenPGP, `@curlew/imap` (inbound parsing only), `@curlew/store` (`SecretStore`, one config
  switch), `app` (daemon decrypt step, key import flow, window reason line).
- **Builds on:** [ADR 0004](0004-sending-and-writing-granted-per-capability.md) (writes behind a
  grant), [ADR 0008](0008-grants-restrict-agents-not-the-person.md) (grants restrict agents, not
  the person), [ADR 0009](0009-agent-access-per-account-and-contact.md) (what an agent may read),
  [ADR 0011](0011-same-app-inside-and-outside-a-sandbox.md) (sandbox),
  [ADR 0014](0014-delta-chat-is-a-protocol.md) §5 (Autocrypt comes before chatmail accounts).
  Does not change any grant.

## Context

Curlew recognises an encrypted mail and stops there. `isEncryptedStructure`
(`packages/protocol/src/bodystructure.ts:194`) matches `multipart/encrypted`,
`application/pgp-encrypted` and S/MIME enveloped data; `packages/imap/src/backend.ts:187` sets
`encrypted: true` on the message; schema v19 carries the flag in `messages` and
`conversation_messages`; and the bubble reads "Encrypted message: it cannot be shown here"
(`app/src/window/conversation-view.ts:1408`).

In Pascal's real index that covers **2314 of 5291 messages in the DeltaChat IMAP folder** — 44 % of
the folder is an empty bubble. The folder is the one place where Curlew's email-chat feature is
supposed to be at its best, and it is the one place where it shows the least. Delta Chat encrypts
every message it can, so the fraction only grows.

Issue #145 scopes the whole of Autocrypt: key generation, header emission, encrypted send, gossip,
groups, verification. That is a large, fail-closed, outbound-facing feature. Reading what is
already in the mailbox is none of those things: it needs one key the person already owns, and it
changes nothing another person ever receives.

## Decision

### 1. Phase 1 is read-only decryption

Curlew imports the person's existing Delta Chat key and decrypts **inbound** messages. It does not
generate keys, does not emit an `Autocrypt` header, does not encrypt a send, and does not touch
`prefer-encrypt` state. Those stay in #145 as later phases.

The reason is the risk gradient. A decrypt that fails leaves the bubble exactly as it is today. An
encrypt that fails sends a friend's message in the clear, or sends nothing to a chatmail relay that
refuses cleartext; that needs the fail-closed machinery, the gossip state machine and a live peer
test. Separating them means 44 % of the folder becomes readable in one small, reversible change.

IMAP stays read-only (`BODY.PEEK`). Decryption reads bytes the sync already fetched; no flag, no
move, no delete.

### 2. Keys come only through the person, and live only in `SecretStore`

Two import paths, both started by the person in the account page:

- **Autocrypt Setup Message.** Delta Chat writes an encrypted setup message to the person's own
  mailbox, locked with a 9-block numeric setup code shown on the Delta Chat device. Curlew finds
  the message (`Autocrypt-Setup-Message: v1`), asks for the code in a dialog, and unlocks the
  transferred key.
- **A Delta Chat backup file**, picked through the file chooser (a portal inside the sandbox,
  ADR 0011).

**The setup code is typed by Pascal himself.** No agent reads it, logs it, stores it, or receives
it through any port. It exists in the dialog's memory for the length of one unlock and is never
written anywhere. The same holds for the backup file's passphrase.

Key material goes to `SecretStore` under `secrets/mail/<account>/`, mode 0600 in 0700
(`secretsDir`, `packages/store/src/desktop-paths.ts:62`), backup tier **`secret`** in
`.werkstatt-state.json`. It is never in `config.json`, the index, a log line, a DTO, MCP output, or
the write log — the same rule chat sessions already follow. The grants of ADR 0008 and 0009 are
untouched: an agent reads decrypted *text* under the existing per-account read gate and has no way
to reach a key, start an import, or learn that a key exists beyond a boolean.

**Rejected:** generating a key in Curlew (phase 1 would then own a second identity for the same
address, and Autocrypt's update rule would make peers pick whichever they saw last); reading Delta
Chat's own `~/.config/DeltaChat` database directly (a private format, a second app's state, and it
breaks in a sandbox); a passphrase in the keyring prompt chain (one more place a code could land).

### 3. A pure OpenPGP library, probed before it is chosen

The candidate is **openpgp.js**: pure TypeScript, no native build, no new bridge, and it runs on
both of Curlew's runtimes in principle. Preference, not commitment — GJS is the constraint, as
#145 already says.

The probe runs before any code depends on it, on **GJS/SpiderMonkey and Node**, and measures:

- **Decrypt wall time on a 50 KB message** with a 4096-bit RSA and a Curve25519 key.
- **Startup cost**: import and key-parse time, because the daemon pays it once per run and the
  bundle pays it in size.
- Whether the library's WebCrypto and stream assumptions hold under gjsify at all.

The responsiveness rule decides where the work runs: **no main-loop stall over 50 ms.** Decryption
therefore runs in the **daemon / sync path**, never in the window. The window reads a body; it does
not hold a key and does not call the port. If the probe shows a pure library cannot meet the
budget, the fallback is a native OpenPGP binding in gjsify (the "fix at the core" rule), not a
slower window.

**Rejected:** a native binding first (a new bridge, a new platform matrix, for a problem a pure
library may not have); shelling out to `gpg` (not present in a Flatpak, and it would put the key in
a second store outside `SecretStore`).

### 4. Decrypted text is stored as plaintext in the index, with a per-account switch

A decrypted body is written into the same fields as any other chat-mail body: the FTS row for mail
(`messages` deliberately has no `body` column, `packages/store/src/schema.ts:65`) and
`conversation_messages.body` for the chat row. The `encrypted` flag stays set — it records how the
message arrived, and the window keeps the lock marker — and a second flag records that the body
below it is decrypted.

This is a deliberate privacy decision, so it is stated plainly: **the index already holds plain-text
bodies** of every other message (`$XDG_DATA_HOME/curlew/index.db`, mode 0600, outside the repo), and
putting decrypted text there means an end-to-end encrypted conversation ends up in the same file as
an unencrypted one. The alternative — decrypt on every view — fails the 50 ms rule, breaks search
(the merged chat search is the feature that makes the index worth having), and would need the key in
the window.

The person decides per account with **`decryptedBodiesInIndex`** (default on, because the whole
point is reading and searching them). With it off, the body is decrypted for display only, is not
written, and is not searchable; the bubble says so once. Turning it off deletes the stored decrypted
bodies of that account. The index stays `derived` in a backup either way: it rebuilds from the
mailbox plus the key.

### 5. Encrypted attachments are ordinary attachments

The decrypted payload is a complete MIME tree. It is walked by the existing parser
(`packages/protocol/src/mime-parse.ts`, `transfer-decode.ts`) and its parts become
`message_attachments` rows exactly like an unencrypted chat mail's, including Delta Chat's voice
messages and stickers (`Chat-Voice-Message`, `Chat-Content`). Thumbnails follow ADR 0017; fetching
follows ADR 0010.

**Open question, unverified:** 183 messages in the DeltaChat folder carry `has_attachments` with no
`message_attachments` rows. The likely connection is that an encrypted message's parts cannot be
listed, but **no cause has been established** — it could equally be a sync ordering issue, a
rebuild gap, or a structure the lister skips. It is measured against real data before phase 1 ends,
and it is not assumed to be fixed by decryption.

### 6. Failure is stated, never silent

No key, wrong key, a key that does not match the recipient, an unsupported cipher, a malformed
payload, a signature that does not verify: the bubble stays an **"Encrypted message"** bubble with a
plain reason ("no key for this account", "this key does not open it") and a way to import a key. The
message row is still written with its headers and its flag. Nothing is dropped, nothing retries in a
loop, nothing crashes the sync, and no decryption failure takes the daemon down. A failure is logged
as a reason and a message id — never a payload, never a key, never a passphrase.

A signature that fails to verify shows the body with a clear warning rather than hiding it: Delta
Chat's own behaviour, and hiding a readable message helps nobody.

### 7. Order for the later phases of #145

Phase 1 ends where #145 continues, in this order:

1. **Peer keys from `Autocrypt` headers** (read and store; still no emission), with the level 1
   update rule and `Autocrypt-Gossip` for multi-recipient mail.
2. **Key emission** on outgoing chat mail, `prefer-encrypt: nopreference` first.
3. **Encrypt on send, fail-closed** — never a silent downgrade, with the canary #145 asks for.
4. **Groups** (`Chat-Group-*`) and encrypted group sends.
5. **Verification**: fingerprint comparison, then secure-join if Pascal wants it.

Nothing in phase 1 may make a later step harder: the key store layout, the port shape and the MIME
walk are the same ones an encrypting Curlew needs.

## Test plan

- **Fixtures are synthetic.** Keys generated in the test for `alice@example.invalid` and
  `bob@example.invalid`; messages built by the test, never a real mail. No real key, no real setup
  code, no real body in the repo — ever.
- **Unit:** encrypted-structure detection, the MIME walk of a decrypted tree, attachment typing,
  every failure reason of §6, and a `SecretStore` round-trip of a key.
- **Both runtimes:** the suite runs on Node and GJS (`gjsify workspace curlew-cli test`), because
  the library choice stands or falls on GJS.
- **Setup-message fixture:** a synthetic Autocrypt Setup Message with a known code, to prove the
  unlock path without touching Pascal's mailbox.
- **Canary:** a test that greps the log output and the index of a decrypt run for key material and
  the setup code and fails if either appears, in the style of the MCP gate canaries
  (`docs/conventions/mcp-gate.md`).
- **Performance gate:** the 50 KB decrypt budget as an assertion, so a library swap cannot
  silently regress the main loop.

## Consequences

- One new pure package, one port, one config switch, a key-import flow in the account page, and a
  dialog that takes a setup code. German strings from the first commit.
- A schema bump for the "decrypted" flag; additive, like every other.
- The daemon gains a step between fetch and write, and a new class of per-message failure that must
  not stop a sync.
- 44 % of the DeltaChat folder becomes readable and searchable — and lands in the index as
  plaintext. §4's switch is the person's answer to that, and the release notes say it in plain words.
- A new dependency whose job is cryptography. It is pinned, and its version is part of what a
  security update means for Curlew.
- Curlew still cannot *send* encrypted mail, so a chatmail account stays unusable (ADR 0014 §5).
  "Delta Chat compatible" still may not be claimed.

## Not verified

- **openpgp.js under GJS/SpiderMonkey.** No probe has run. Whether it loads, whether its WebCrypto
  and stream use is satisfied by gjsify, and whether it meets the 50 ms budget are all open. The
  library choice in §3 is a preference with a measurement attached, not a result.
- **Real Delta Chat setup-message and backup formats.** The shape of the Autocrypt Setup Message is
  read from the Autocrypt level 1 specification, not from one of Pascal's own messages; the backup
  file format has not been inspected at all. Both are checked against a real artifact before the
  import flow is built.
- **The 183 `has_attachments` rows without parts** (§5). The number is measured; the cause is not.
- **Which ciphers the 2314 messages actually use.** No survey of key types or algorithms in the
  folder has been done, so "unsupported cipher" is a category, not a known case.
- **Whether decryption alone makes those bubbles correct.** A decrypted Delta Chat message may still
  need header handling (groups, `Chat-Group-*`) to be shown as the right conversation.
