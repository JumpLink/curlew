# Changelog

## 0.4.0 — 2026-12-27

SMS as a full protocol, sharing places and pictures, and a more dependable background service.

**New**

- SMS is a protocol of its own, shown only where a modem is found (#616). Links, numbers and short
  codes can be texted (#598, #621), sent texts show whether they were delivered (#631), senders can
  be blocked (#600) and a text the modem did not take is retried (#599).
- Show shared places and send your own location (#649).
- Paste a picture into a message (#605), and picked files appear as tiles with a remove button (#658).
- Unsent text is kept per chat (#648).
- Attachments and voice notes are offered from any network that reaches the person (#615).
- The `.deb` and `.rpm` packages bring the background service's user unit, not enabled (#643).
- The access question for an agent can be answered in the window (#609).
- Agents can ask what a person can be sent (#653).
- A development build can use the real accounts on request (#654).

**Changed**

- Free protocols are listed first in accounts and onboarding (#613).
- Edit and delete are offered only as long as Signal and WhatsApp allow them (#610).
- The macOS packages are for Apple silicon only; gjsify no longer builds for Intel Macs.
- Built with gjsify 0.66.3.
- After updating, restart the background service and the window: the daemon protocol goes from 11
  to 12.
- The index schema goes from 32 to 37. Going back to 0.3.0 with the same index is not supported:
  0.3.0 refuses to open it.

**Faster**

- The background service no longer rebuilds every conversation for new chat messages or a sync that
  changed nothing, and a full rebuild runs in its own process (#640, #642, #646).

**Fixed**

- Mail is fetched after wake-up, and a locked keyring is reported (#656). A silent mail server no
  longer stalls later syncs (#655).
- A slow network no longer asks you to log in to Matrix or Telegram again (#659).
- WhatsApp connects again: the current client version is announced (#603).
- Signal group messages use the right server path (#626), sends wait out a reconnect (#601) and
  your own sent messages can be edited and deleted (#607).
- Deleting a message in an XMPP room works with other clients (#617).
- A long SMS arrives complete and finishes sending (#635, #636), and SMS follows a modem that
  comes up late or reconnects (#624, #628, #630).
- A file can be played right after sending it (#652).
- A full system partition no longer breaks the index (#651).
- Adding a mail account from the window on Linux failed: the window had no keyring driver.

## 0.3.0 — 2026-12-11

Group chats, voice, search and a faster window.

**New**

- Send into group chats on WhatsApp, Signal and XMPP (#553, #554, #555), and into encrypted Matrix
  rooms (#521). Group sending is new on every protocol and has had little use on real accounts yet;
  Matrix encryption is untested against a real homeserver, so treat it as experimental.
- Record and send voice messages (#543), and transcribe voice notes and dictate into the composer
  on your own machine (#545). One microphone button picks the mode (#551).
- Sends are pending, confirmed or failed, and a failed one can be retried (#544).
- Mute and favourite conversations (#534, #537), and an Unread group in the list (#503).
- Search matches across punctuation and case, runs on an FTS5 index (#517, #574) and steps through
  the matches in a chat (#518). Mentions are clickable names (#504).
- Reactions show under every bubble (#520).
- Read access for agents can be granted for a whole group chat with one rule (#577).
- The new MCP tool `message_react` puts an emoji reaction on a chat message, or takes it back. It
  needs the same write access as `send_message` (#589).
- SMS over ModemManager on phones that have a modem, Linux only (#578).
- Linux arm64 packages: `.deb`, `.rpm` and a Flatpak (#561, #562, #563).
- Touch: the composer lifts above the on-screen keyboard (#583), rows have a context menu and the
  list pulls to refresh (#571), bubbles have a context bin (#570).
- The IMAP account password can live in the keyring (#539).
- A development build profile (#559).

**Faster**

- Switching between the list and a chat stays responsive under load (#549).
- Contact search no longer waits 15 seconds (#552).
- The search index backfill finishes quickly (#582).

**Fixed**

- A Signal group message goes out even when some members have no Signal account (#586).
- Clicking a notification brings the window to the front (#588).
- The window builds again with `sharp` kept external (#587).
- Edited text stays in the bubble (#540), unread rows keep their section (#512), the selection bar
  stays narrow (#514) and the composer is opaque (#573).

## 0.2.2 — 2026-11-20

Fixes from the first days of use.

- Scrolling a chat with a finger no longer selects message text; mouse and touchpad can still
  select it (#464).
- The long-press menu of a message is one compact row of icon buttons that fits a phone-width
  window (#465).
- The background service takes over receiving at once after a crash or restart instead of waiting
  about 90 seconds (#399).
- The sidebar no longer shows a cut-off "Conversations" title in a narrow window (#468).
- The welcome screen's Delta Chat page without a mail account no longer leaves a large gap (#479),
  and Terms of Service links name their messenger instead of being cut off (#480).
- The Flatpak no longer warns about GNOME Online Accounts on start when they are reachable (#478),
  and `check` no longer reports GNOME as failed there for the missing Evolution Data Server (#422).

## 0.2.1 — 2026-11-19

A packaging release; the app itself is unchanged from 0.2.0.

- Every package now ships with its release record, so the download page shows the macOS `.dmg` and
  `.zip` as signed and notarised (they already were in 0.2.0; the page could not tell).
- Screenshots keep the window's rounded corners and shadow and come in a light and a dark variant.

## 0.2.0 — 2026-11-19

The first public release.

### What Curlew does

- One list for your mail and your chats from Telegram, Signal, WhatsApp, Matrix and XMPP. A person
  you reach on several messengers is one contact, with a default messenger you can change.
- Read and reply in the same window: text, pictures, videos, voice messages and files, sent and
  received the same way on every protocol, with reactions, edits, deletions and replies where the
  chat supports them.
- Mail threads that carry the `Chat-Version` marker show as email chats in the Delta Chat style.
  Sending the marker is a setting of each mail account and off by default.
- One search across chats and mail.
- A background service keeps receiving while the window is closed, so Signal and WhatsApp, which
  keep no server archive, miss nothing.
- A welcome screen walks through the protocols and accounts on the first start. Every setting is
  in the window; nothing needs the command line.
- AI assistants can use your messages over MCP only after you turn AI on, and then only per
  account and contact as you allow. AI and read receipts are off by default.
- English and German.

### Packages

- Linux: Flatpak, `.deb` and `.rpm` (x86_64). Mail accounts from GNOME Online Accounts work in
  every Linux package.
- macOS (Apple silicon and Intel): `.dmg` and `.zip`, signed and notarised. Preview, chat only.
- Windows (x64): `.msi` and `.zip`, not signed yet, so SmartScreen warns on first start. Preview,
  chat only.

### Known limits

- Signal, WhatsApp and XMPP groups can be read but not written to yet (#448); Telegram and Matrix
  groups can.
- Matrix sends to unencrypted rooms only; encrypted rooms are read.
- WhatsApp is an unofficial client and can get the account banned; Signal does not license
  third-party clients. Both show their terms before you enable them.
- Compatibility with Delta Chat itself is not confirmed against a live peer yet.
- Not on Flathub yet.

The development changelog up to this release:
[docs/project/history-before-0.2.0.md](https://github.com/JumpLink/curlew/blob/v0.2.0/docs/project/history-before-0.2.0.md).
