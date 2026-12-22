# SMS/MMS roadmap — Curlew as the messaging app of a Linux phone

How the SMS backend (`packages/sms`) grows into the SMS/MMS app of a Linux phone, through the
generic app layer. The first such phone is a OnePlus 6T running [Atoll](https://github.com/atoll-os/atoll). Compared against
the two codebases that already solved it — **Chatty** v0.8.9 and **VibeOS messaging** — plus
what Curlew has today.

Sources behind the evidence:

- **Curlew**: this repo. `Ch` and `M` below refer to the other two.
- **Ch** = [Chatty](https://gitlab.gnome.org/World/Chatty) tag `v0.8.9` (Phosh; one GTK process, ModemManager
  and mmsd over D-Bus).
- **M** = `apps/messaging` of [VibeOS](https://github.com/pulpoff/vibeos) `main` on 2026-12-11 (VibeOS messaging; a D-Bus service
  owns modem and store, the window is only a client).

Method: every "has" claim carries a `file:line`; what could not be found says **not found**.
The claims reused from an earlier comparison of VibeOS's apps with GNOME Calls and Chatty were
re-checked against the sources; one line moved: Chatty's mmsd evidence is
`chatty_mmsd_send_mms_async` (Ch:src/mm/chatty-mmsd.c:731) and `chatty_mmsd_process_mms`
(Ch:src/mm/chatty-mmsd.c:120), not the ModemManager-settings callback at :2136. What only a
phone can answer is listed under [Open questions](#open-questions); nothing below guesses those
answers. ADR 0027 (`docs/adr/0027-sms-over-modemmanager.md`) lists its own to-measure items;
they are folded in here rather than duplicated.

Curlew's structural advantage, kept in mind throughout: the receiving daemon
(`app/src/core/actions/daemon.ts:9–16`) runs with or without a window, and the SMS backend is
`delivery-only` (`packages/sms/src/manifest.ts:31`), so receive and notify do not depend on a
GTK process staying up. Chatty has no such process (Ch:src/chatty-notification.c:40–53 sends
its notification from the app itself); VibeOS is built the same way as Curlew
(M:src/sms-service.c:39–68 publishes the service the window talks to).

## Feature table

| Feature | Curlew today | Chatty | VibeOS messaging | What Curlew should take, and from whom | Size |
|---|---|---|---|---|---|
| MMS send/receive via mmsd-tng | missing — binary WAP push is left on the modem for "the MMS daemon" (`packages/sms/src/map.ts:25`) but no mmsd client exists | has — send `chatty_mmsd_send_mms_async` (Ch:src/mm/chatty-mmsd.c:731), attachments built at Ch:src/mm/chatty-mmsd.c:493, receive `chatty_mmsd_process_mms` (Ch:src/mm/chatty-mmsd.c:120), recipients parsed at Ch:src/mm/chatty-mmsd.c:1037–1056 | handoff only — MMS notification PDUs are left for mmsd-tng (M:src/sms-modem.c:78, 148–149); an MMS UI is not found in the checkout | the mmsd D-Bus client from Chatty (both directions); the leave-binary-for-mmsd rule Curlew already follows (`map.ts:25`) is the right coexistence line | L |
| attachments | missing — backend declares none (`packages/sms/src/manifest.ts:25–26`; sender features `packages/sms/src/send.ts:19–26`) | has — per-attachment list into the mmsd message (Ch:src/mm/chatty-mmsd.c:493) | storage schema has `parts` with `uri`/`content_type` (M:src/sms-store.c:62–69); an attachment UI is not found | attachment plumbing from Chatty, riding on MMS receive | M |
| group texts | missing — `groups: false` (`packages/sms/src/manifest.ts:20`); one send, one `to` (`packages/sms/src/send.ts:37–57`) | has — MMS to N recipients (Ch:src/mm/chatty-mmsd.c:1037), `win.new-group-chat` (Ch:src/chatty-window.c:627, 772) | has two ways: `conversation_participants` (M:src/sms-store.c:40–45) and a group text sent once per destination (M:src/sms-service.c:75, 82) | per-destination SMS groups from VibeOS first (works without MMS); MMS groups from Chatty later | M |
| delivery reports shown in UI | built (step 1) — a status report marks the sent text delivered or not delivered (`packages/sms/src/session.ts`, `references.ts`); measured on the 6T: a text to the own number was marked delivered within seconds (Q3) | has — report requested per send (Ch:src/mm/chatty-mm-account.c:1677–1681), report marks the send DELIVERED and is written to history (Ch:src/mm/chatty-mm-account.c:835–849), status persisted (Ch:src/chatty-history.c:103–110), footer glyphs (Ch:src/chatty-message-row.c:224–231) | has — report matched by TP-MR in memory, 256 at most because TP-MR is a byte (M:src/sms-service.c:70–76, 106–107), status column (M:src/sms-store.c:53), `delivery-reports` setting (M:src/sms-service.c:108) | request-on-send and the persisted status from Chatty; the TP-MR match table and its size cap from VibeOS | M |
| multipart/long texts | partial — own cap of 1000 chars, longer text refused (`packages/sms/src/send.ts:16, 52–56`); the modem itself splits (comment at `send.ts:15`); a `RECEIVING` partial is left alone (`packages/sms/src/map.ts:23`) | has — no cap, the whole text goes to ModemManager (Ch:src/mm/chatty-mm-account.c:1679) | has — `Send` takes the text with no length check (M:src/sms-service.c:50–51) | from Chatty: trust the modem's segmentation, replace the refusal with a soft warning | S |
| multiple modems/SIMs | missing — one fixed account `modem` (`packages/sms/src/manifest.ts:7`, `backend.ts:53`), the first Messaging-capable modem wins (`packages/sms/src/modem.gjs.ts:61`) | has — a device list, per-modem lookup (Ch:src/mm/chatty-mm-account.c:240–252) | missing — the first modem with Messaging wins (M:src/sms-modem.c:296–309) | the device list from Chatty; needs the dual-SIM measurement first (Q7) | M |
| blocked numbers | missing — row actions are select/read/favourite/mute only (`app/src/window/conversation-list-model.ts:1088–1102`); a block list is not found | has — Block action (Ch:src/chatty-window.c:383), per-account `blocked_chat_list` (Ch:src/mm/chatty-mm-account.c:1365–1369), settings page (Ch:src/dialogs/chatty-settings-dialog.c:1126–1127); enforcement on incoming texts not verified | has, at the service — blocked senders are archived and not notified (M:src/sms-service.c:94), `blocked` column (M:src/sms-store.c:37), block action in the list (M:src/conversation-list.c:56, 154), management page (M:src/blocked-contacts.c:12–26) | VibeOS's placement: the flag lives in the store, the daemon enforces on receive, the row action only sets it | M |
| notifications with window closed | has — daemon-side, one per chat, click opens the window at the chat (`app/src/core/lib/message-notifications.ts:25, 34–37, 173`); what notifies is pure (`app/src/core/lib/message-notices.ts:1–7`) | missing — sent from the app process (Ch:src/chatty-notification.c:40–53) | has — the service notifies (M:src/sms-service.c:95, 97–100), up to 7 messages per conversation (M:src/sms-service.c:34–36) | nothing — already the strongest of the three; verify on the phone (step 0) | — |
| background service surviving a crashed window | has — user unit with `Restart=on-failure` (`contrib/systemd/curlew-daemon.service:41`), backoff `RestartSec=30` (:47), linger instructions (:16); sends ride the same daemon (`app/src/core/actions/daemon.ts:31–34`) | not found — one GTK process, no service unit in the checkout | has — the D-Bus service is the receiving process (M:src/sms-service.c:39–68) | nothing — verify polkit in the daemon's session (Q1) | — |
| swipe actions on conversation rows | missing — the Priel swipe bin exists as a seam (`app/src/window/priel.ts:66, 139`) but no conversation row uses it (`newSwipeBin` appears only in `priel.ts` and its test); rows show a context-bin menu instead (`app/src/window/conversation-list.ts:270`) | not found — rows have menus, no swipe code in 0.8.9 | has — thresholds tuned: commit at 40% of width, fling band, 300 ms settle (M:src/msg-swipe.c:7–13); disabled while selecting or in the archived list (M:src/conversation-list.c:141–142) | from VibeOS: the thresholds and the disabled-state rules, onto Curlew's existing Priel seam | S |
| archive | missing — no archive action (`app/src/window/conversation-list-model.ts:1088–1102`), no archived flag found | has — archive filter model and `show_archived` (Ch:src/chatty-chat-list.c:51, 58, 70–79) | has — `SetArchived` on the service (M:src/sms-service.c:55–56), archived flag and archive/unarchive actions (M:src/conversation-list.c:51, 56, 151–152) | the filter from Chatty; the flag-and-method placement from VibeOS | M |
| search | has — sidebar search entry (`app/src/window/conversation-list.ts:351`), scope saved (`app/src/window/conversation-list.ts:76–79`), in-chat match stepping (`app/src/window/conversation-view.ts:452–488, 856–879`) | has — search bar and entry in the sidebar (Ch:src/chatty-side-bar.c:32–34) | has — search button and `show-search` (M:src/conversation-list.c:885, 68) | nothing — at parity | — |
| `sms:`/`smsto:` links and texting a contact's number | has — the desktop entry registers both schemes (`app/data/eu.jumplink.curlew.desktop`); a link opens the thread of that number or a draft, the body in the composer, never sent by itself (`app/src/window/sms-link-model.ts`, `openSmsLink` in `app/src/window/window.ts`); a running window takes the link over the bus (`app/src/window/main.ts`); the new-conversation picker offers contacts by phone number and a typed number (`app/src/window/new-conversation-model.ts`); an address-book number without country code finds the international sender (`samePhone` in `packages/protocol/src/messenger.ts`) | not compared | not compared | nothing — Atoll's Contacts "Message" button and web pages reach Curlew through this (atoll-os/atoll#135) | — |
| message status / failure retry | partial — a send is pending or failed in window memory (`app/src/window/pending-send-model.ts:19–22`); an automatic retry is not found; a failure after the daemon restarted is not reconstructed | partial — failure shown in the footer (Ch:src/chatty-message-row.c:226–227); automatic send retry not found; receiving-side stuck-SMS cleanup exists (Ch:src/mm/chatty-mm-account.c:746, 800, 832) | has — retry ladder 5 s doubling to 2 h, given up 20 min after the first try (M:src/sms-service.c:29–33), `Resend` "Tap to try again" (M:src/sms-service.c:52–53), retry start persisted (M:src/sms-store.c:58) | the whole ladder from VibeOS: persisted start, doubling backoff, an explicit give-up that surfaces as a failed bubble | M |
| emergency / short-code / name senders | partial — a name sender gets a `name:<name>` chat id, which cannot be replied to (`packages/sms/src/map.ts:51–56`); sending requires a `+` country code, so short codes are refused (`packages/sms/src/send.ts:38–41`); emergency handling not found | short-code and alphanumeric-sender handling not found in 0.8.9 | partial — the modem's country is read for number formatting (M:src/sms-service.c:44–45); special-sender handling not found | from VibeOS: take the country from the modem instead of refusing; make `name:<name>` chats readable (sender shown, composer hidden). Emergency numbers are a dialer concern, not messaging — not found in any of the three | S |
| USSD | not found | not found in 0.8.9 | not found in `apps/` | not part of any of the three messaging apps; belongs to a modem-settings/call app if the phone needs it at all (Q10) | — |
| ModemManager ownership vs other readers (mmsd-tng, Atoll's app) | partial — every text is deleted once indexed (`packages/sms/src/session.ts:47, 50, 59–64`); binary WAP push is left for the MMS daemon (`packages/sms/src/map.ts:25`); the race with Atoll's own messaging app is unresolved (ADR 0027) | deletes too — sent texts after history write (Ch:src/mm/chatty-mm-account.c:258), status reports once consumed (Ch:src/mm/chatty-mm-account.c:852) | deletes regular texts, leaves MMS notification PDUs explicitly for mmsd-tng (M:src/sms-modem.c:148–149) | from VibeOS: keep the leave-for-mmsd line and make "delete only what we classified" the rule; the Atoll coexistence is a measurement first (Q6), then a policy decision | M |

## Ordered steps

Each step is PR-sized, names what it depends on, and says its test. Sizes repeat the table.
Phone-replacement order first: what a daily-driven phone must not get wrong (receive and notify
already work — verify; then delivery state, multipart, reachable senders, retry), then MMS,
then comfort features.

**0. Verify receive and notify on the 6T — measurement, no code.** The daemon as a user unit
with linger receives SMS and notifies without a window; clicking opens the chat
(`message-notifications.ts:25, 34–37, 173`). Blocked on nothing. Test: the ADR 0027 measurement
protocol — daemon session polkit (Q1), live `Added` signal and timestamp format (Q2). This is
the gate for everything below: if polkit blocks the daemon's session, the design changes before
any feature does.

**1. Delivery state for own sends (M) — built.** The sender reads the sent text's
`MessageReference` (TP-MR) before deleting the copy and keeps number, reference and send id in
`sms-references.json` in the backend's secrets dir (newest 256, seven days), so a report that
comes after a daemon restart, or to another process than the one that sent, still matches. The
session turns a status report into a `peer-delivery` event: `DeliveryState` 0x00–0x1F delivered,
0x40–0x7F failed, anything else (still trying, unknown) no event; the report is deleted either
way. The store keeps it in `conversation_messages.peer_delivered` (schema v35), on the local echo
because SMS never hands the sent text back; a failure never undoes a delivery. The bubble shows a
dim check "Delivered", or a warning "Not delivered"; "Read" (accent check) wins over both. Measured
on the 6T (2026-12-19): the report came and matched. Request delivery reports on send, stop deleting
status reports silently (`session.ts:49–51`), match them to the send by TP-MR, and add
`delivered` to the pending-send states (`pending-send-model.ts:19–22`) so the bubble footer can
show it, Chatty-style (`chatty-message-row.c:224–231`). Depends on: step 0 and Q3 (does this
modem emit reports at all). Take: request-on-send from Chatty
(`chatty-mm-account.c:1677–1681`), the TP-MR match table from VibeOS
(`sms-service.c:70–76, 106–107`). Test: unit — a fake status-report PDU marks the matching fake
send delivered; UI — the footer glyph appears on the delivered bubble.

**2. Multipart send (S).** Replace the 1000-char refusal (`send.ts:52–56`) with ModemManager's
own segmentation (Chatty passes the whole text, `chatty-mm-account.c:1679`) and a soft
character counter; keep a hard refusal only past a sane safety cap. Depends on: Q4 (does a long
send arrive concatenated on the peer phone). Test: unit — the cap logic; live — a 300-char
send to a second phone arrives as one text.
Measured on the 6T (2026-12-19): ModemManager splits and sends, but over IMS each part takes
about 63 s, so a 9-part text needs minutes. The fixed 5-minute send timeout fired mid-send:
the text arrived whole, but Curlew had reported it as "may or may not have gone out", and the
copy was deleted while still sending, which risks cutting off the rest. Now the wait grows with the part
count (`packages/sms/src/parts.ts`), a timed-out copy is deleted only once ModemManager reports
it sent, and the cap is 15 parts as well as 1000 characters. The composer counts the parts
(`app/src/window/sms-counter-model.ts`) once the first SMS is nearly full. A received text whose
last parts never come would stay `RECEIVING` on the modem for good; after three days, and at least
an hour after the daemon first saw it, the daemon puts a note in the chat and deletes it
(`packages/sms/src/session.ts`). ModemManager shows who wrote it, not the parts it has. Chatty
deletes such a text silently after a week.

**3. Reachable senders: short codes and names (S) — built.** The number rules live in `packages/sms/src/number.ts`; the national form takes the SIM's home country from `Sim.OperatorIdentifier`. Not measured on a phone. A number without `+` is refused today
(`send.ts:38–41`), which blocks short codes; take the modem's country for formatting instead
of a hard requirement (`sms-service.c:44–45`). Make `name:<name>` chats (`map.ts:51–56`)
readable: sender shown, composer hidden. Depends on: nothing; Q8 sharpens it. Test: unit —
short-code normalization; live — receive a bank's alphanumeric-sender text and read it in the
window.

**4. Failure retry (M) — built.** The outbox is `send_outbox` (schema v33); the ladder is `packages/store/src/outbox.ts`, the loop `app/src/core/actions/outbox.ts`. The person's SMS send retries a modem that did not take the text (5 s doubling, last try at 20 minutes, then a failed bubble with Retry); the daemon finishes rows whose sender is gone. An agent's send is one try. Not measured on a phone. An outbox in the store with a persisted retry start
(`sms-store.c:58` is VibeOS's column), the 5 s-to-2 h doubling ladder with a 20-minute give-up
(`sms-service.c:29–33`), a failed send surfaced as a failed bubble with "try again"
(`sms-service.c:52–53`). Depends on: nothing — builds on the existing pending-send model
(`pending-send-model.ts`). Test: unit — the ladder's timing with an injected clock; a send
failing mid-ladder and finishing after a daemon restart.

**5. MMS receive via mmsd-tng (L).** A D-Bus client for mmsd in the sms package (the shape of
`modem.gjs.ts`, talking to mmsd), attachments into the index, the manifest's attachment
capabilities turned on (`manifest.ts:25–26`). Curlew already leaves the binary WAP push for
mmsd (`map.ts:25`). Depends on: mmsd-tng present and running on the phone (Q5) and step 7's
ownership policy not regressing. Take: receive path from Chatty
(`chatty_mmsd_process_mms`, `chatty-mmsd.c:120`). Test: unit — a fake mmsd over a fake bus
delivers one MMS with two attachments; live — an MMS from a second phone.

**6. MMS send, attachments, groups (L).** Composer attachments for the SMS backend, group
texts as MMS to N recipients (`chatty-mmsd.c:1037`), per-destination SMS groups as the
no-MMS fallback (`sms-service.c:75, 82`). Depends on: step 5, and the app layer's attachment
send path (blocked by `send.ts:21` features today). Test: unit — the fake mmsd takes a send
with attachments and recipients; live — an MMS group round-trip on a German carrier (Q9).

**7. Ownership and coexistence (M).** Decide, from Q6's measurements, whether Curlew or
Atoll's own messaging app owns the modem; keep "delete only what we classified, leave what
mmsd needs" (`map.ts:25` pattern, `sms-modem.c:148–149`) as the invariant; make the two-reader
race a documented policy instead of an accident. Depends on: Q5, Q6. Test: integration on the
phone — both consumers running, no lost MMS notification, no duplicated text.

**8. Blocked numbers (M) — built.** The set is `blocked_senders` (schema v34, `packages/store/src/blocked.ts`), keyed by the chat's normalized remote id, so `55 555` and `55555` are one sender; the delivery engine stores a blocked sender's text as read, which no notice planner announces (there is no archive yet, step 10). The row menu of an SMS conversation has Block/Unblock; the menu's "Blocked numbers" dialog lists senders with Unblock. A national and a `+` form of one number are separate chats today and so separate blocks. Not measured on a phone. A `blocked` flag in the store (`sms-store.c:37`), enforced by the
daemon on receive — archived, not notified (`sms-service.c:94`) — plus a row action and a
management page (`blocked-contacts.c:12–26`). Depends on: nothing. Test: unit — a blocked
sender's text lands archived and produces no notification.

**9. Swipe actions on conversation rows (S).** Wire the existing Priel seam
(`priel.ts:66, 139`) into conversation rows, with VibeOS's thresholds
(`msg-swipe.c:7–13`) and disabled-state rules (`conversation-list.c:141–142`), acting on the
row menu's actions (`conversation-list-model.ts:1091–1102`) — archive once step 10 lands.
Depends on: Priel present on the phone image (not verified). Test: UI test against the Priel
test kit; unit — the action mapping.

**10. Archive (M).** An archived flag on conversations, a filter in the list
(`chatty-chat-list.c:70–79`), an "Archived" entry point, and a row action
(`conversation-list.c:151–152`). Depends on: nothing; pairs with step 9 for the swipe action.
Test: unit — the archived conversation leaves the main list; UI — archive and unarchive
round-trip.

**11. Multiple modems/SIMs (M).** One account per modem instead of the fixed `modem`
(`manifest.ts:7`, `backend.ts:53`), the device-list pattern from Chatty
(`chatty-mm-account.c:240–252`). Depends on: Q7 (two populated SIMs → two Messaging objects on
the 6T). Test: unit — two fake modems become two accounts with separate receive and send.

## Open questions

Measured on the 6T, not guessed here. Q1–Q6 extend ADR 0027's list; none of them has an answer
in code.

1. **Polkit in the daemon's session**: does a lingering user unit — no graphical session —
   reach ModemManager on the Atoll image? Gates step 0 and the whole roadmap.
2. **Live `Added` signal and timestamp format**: what the modem actually emits
   (ADR 0027 already names this).
3. **Delivery reports**: does this modem return status reports when
   `delivery-report-request` is set, and which TP-MR reference do they carry back? Gates step 1.
   **Answered (2026-12-19, OnePlus 6T, Vodafone.de):** yes; the status report carries the TP-MR
   that `MessageReference` gave the send, and the report matched.
4. **Multipart**: does a >160-char send through this ModemManager/modem pair arrive on the
   peer as one concatenated text? Gates step 2.
   **Partly answered (2026-12-19, OnePlus 6T, Vodafone.de):** the parts go out (UCS-2, a UDH
   per part) about 63 s apart over IMS; the 6T's own receiver joined all 9 under one reference
   and the 601 characters arrived whole (shown only after a daemon restart: fixed in #636).
5. **mmsd-tng**: is it present and running on the phone image, and what APN settings does it
   need? Gates steps 5–7.
6. **The other reader**: does Atoll's own messaging app read and delete texts concurrently
   with Curlew — and which app stays on the phone? Gates step 7 (ADR 0027 names the conflict).
7. **Dual SIM**: with both slots populated, does ModemManager expose two Messaging objects on
   the 6T? Gates step 11.
8. **Alphanumeric senders**: what does a German bank's name-sender PDU look like on this
   modem — number field, encoding, timestamp? Sharpens step 3.
9. **MMS round-trip**: does a German carrier accept an mmsd-tng send (single and group) at
   all? Gates step 6.
10. **USSD**: does the phone's daily use need it (balance checks), and if so it belongs in a
    modem-settings or call app — none of the three codebases has it.
