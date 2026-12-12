# ADR 0027 — SMS is a delivery backend over ModemManager, one thread per number

- **Status:** Proposed (2026-12-09). Needs Pascal's approval.
- **Scope:** `@curlew/sms` (new), `app` (registry, grants, Flatpak finish args, platform gating),
  `docs/`.
- **Builds on:** [ADR 0001](0001-multi-protocol-messenger.md) (a backend per network),
  [ADR 0004](0004-write-grants.md) (sending only behind a grant),
  [ADR 0011](0011-same-app-inside-and-outside-a-sandbox.md) (Flatpak access stays narrow).

## Context

A phone running Linux (the OnePlus 6T with Atoll) receives SMS through ModemManager. Atoll's own
messaging app talks to it directly. Curlew should show those texts next to mail and chats and let a
person reply, instead of a second inbox.

ModemManager keeps texts on the modem or SIM. Curlew deletes a text from the modem once its index has
it. After that the index is the only copy, which is the same contract as WhatsApp and Signal.

## Decision

1. **A `delivery` backend named `sms`, syncModel `delivery-only`.** It reuses `receiveDeliveries`
   and the daemon's follow mode. No new driver kind.
2. **One account: the modem.** The id is the fixed string `modem`, never the number or the IMEI. No
   account is listed when ModemManager is absent or has no modem with messaging.
3. **One thread per remote number**, in canonical form (`normalizeAddress('phone', …)`). A sender
   that is a name ("ExampleShop") gets the chat id `name:<name>`, has no address and cannot be
   answered. Names of known numbers come from the contacts layer, not from the backend.
4. **Remote ids are content hashes** of number, text and send time, so a text that was handed over
   but not deleted comes again onto the same stored message.
5. **Deletion is the acknowledgement.** A text is deleted from the modem at the next `nextBatch`,
   as with the other delivery backends. A session closed earlier leaves it on the modem.
6. **What is left alone:** a text still `RECEIVING` (parts missing), and a binary text with no
   body (a WAP push, an MMS notification), which belongs to the MMS daemon. Status reports
   (`PduType` 3) are consumed and deleted, not shown.
7. **Sending needs `sms.send`**, target `<account>/<number>`, like every other backend. The number
   must carry a country code. Curlew caps a text at 1000 characters and refuses a longer one,
   because the modem would split it into parts and each part is billed. The modem call is
   `Messaging.Create` → `Sms.Send` → `Delete`.
8. **Linux only.** `backendAvailable` refuses `sms` on Windows and macOS.
9. **The Flatpak gains `--system-talk-name=org.freedesktop.ModemManager1`.** ADR 0011 kept the sandbox
   narrow; this is a new hole, but only a name on the system bus, and without a modem the backend
   lists nothing. It is the narrowest access that makes the backend work in the Flatpak.
10. **The D-Bus part sits behind a port** (`ModemPort`). `modem.gjs.ts` is the only file with
    `gi://`; everything else runs on Node against an in-memory modem.

## Authorisation

ModemManager's polkit action `org.freedesktop.ModemManager1.Messaging` ("Send, save, modify, and
delete text messages") defaults to `allow_active=yes`, `allow_inactive=no`. An active local session
may send and delete. The systemd user unit of the daemon runs in the user's session, so this
holds while the person is logged in at the seat. A daemon on an inactive session would be refused;
that is **to measure on the 6T**.

## Tested and not tested

Tested: the mapping, the batch and acknowledge order, follow mode, the sender's refusals (unit,
GJS and Node), and the real GIO client against a fake ModemManager on a private session bus
(`npm run test:sms-dbus`).

**To measure on the 6T:** the Timestamp format of the real modem, that `Added` fires for texts that
arrive while the daemon runs, the polkit result in the daemon's session, how long `Sms.Send` takes,
multipart texts, and the coexistence with Atoll's messaging app and mmsd-tng (two readers of one
modem would race for deletion).

## Consequences

- SMS appears in the conversation list with the existing chat window; reply uses the `phone` address.
- A send the modem does not take is retried (outbox, schema v33): 5 s doubling to 2 h, the last try 20 minutes after the first, then a failed bubble with Retry. Only a failure the modem reported as "not sent" is retried, and every try re-checks the account and the permit.
- No MMS, no group texts, no delivery state in the UI (reports are consumed only).
- Atoll's messaging app and Curlew must not both delete texts. Which one owns the modem is open.
- Enabling the `sms` backend on a phone where another app (VibeOS/Atoll messaging, mmsd-tng) reads the modem makes Curlew take the texts away from it, because delivered texts are deleted from the modem. Enable it only where Curlew is the SMS app.
