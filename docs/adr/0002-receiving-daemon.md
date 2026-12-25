# ADR 0002 — the receiving daemon, and the lease that keeps two of them apart

- **Status:** Accepted (2026-09-29), extended by
  [Amendment (2026-11-14, the daemon owns the pull sync)](#amendment-2026-11-14-the-daemon-owns-the-pull-sync) — §8, §9 and §10
- **Scope:** `@curlew/protocol` (`DeliveryOutcome`), `@curlew/store` (the receive path,
  schema v6), `app` (`curlew daemon`, `curlew sync`)

## Context

ADR 0001 §2 splits the backends by sync model. A **server archive** backend (IMAP, Telegram,
Matrix, XMPP) can be read whenever: the network still has the history, and `curlew sync`
walks a cursor. A **delivery-only** backend (Signal, WhatsApp) cannot. The server holds a
message for a device only until that device acknowledges it; after that nothing anywhere else
in curlew's world has it, and what `receiveDeliveries` wrote is the only copy — `state` in
the backup sense, not `derived`.

That makes "sync every so often" a data-loss window, not a freshness window. WhatsApp unlinks a
linked device that has not connected for about 14 days; Signal does something similar. Inside
that window the only cure is a run, and a human has to be there to start it. ADR 0001's
consequences said a daemon (a systemd user unit) arrives with the first delivery-only backend;
this is that decision record.

Three things stand between the current code and a daemon that can be left running unattended.

**A follow session never ends.** `DeliverySession.nextBatch()` resolves `null` when the session
is over; in `catch-up` mode that is once the backlog is delivered, in `follow` mode only after
`close()`. `receiveDeliveries` runs one account after another, awaiting each — fine for a
catch-up run, structurally wrong for a daemon: two accounts would take turns, and the second
starves for as long as the first is connected.

**Nothing stops a run from outside.** `receiveAccount` has no cancellation. A daemon that
cannot be stopped cleanly is worse than no daemon: `systemctl stop` escalates to SIGKILL, and a
delivery-only network's in-flight batch is only safe because it was acknowledged after the
write.

**Nothing keeps `sync` and the daemon off the same account.** Both open a socket to the same
device. Two connected devices on one Signal account consume two slots and both acknowledge, so
the two runs interleave and each sees the other's share — neither ends up with a complete
picture, and a reconnect storm on one is a reconnect storm for both.

## Decision

### 1. Scope: the enabled delivery-only backends, every account, `follow`, concurrently

`curlew daemon` receives the backends whose manifest declares `syncModel: 'delivery-only'`
and that the config enables — today Signal and WhatsApp — for every account each of them
lists, in `mode: 'follow'`, all accounts **at once**. The choice of driver is still
`isDeliveryBackend()`, never a backend name; the config decides which are enabled, and the
terms gate still runs, so enabling the daemon cannot reach a backend the user did not accept.

`receiveDeliveries` keeps its account loop sequential for `catch-up` (a bounded run reports per
account, and one slow account must not starve the others of the time budget) and runs them
concurrently for `follow`, where the loop is the point: it must not be a queue.

Mail and chat backends stay on `curlew sync`. They are pull models with a cursor; a daemon
buys them nothing and would keep the index's write path busy for hours to no end.

### 2. Stopping from outside: an `AbortSignal` on the receive path

`DeliverySyncOptions` takes a `signal`. On abort the engine closes the session, `nextBatch()`
resolves `null`, and the account loop ends **normally** — a stopped daemon is a successful
run, not an error in the log. `SIGTERM` and `SIGINT` abort it, every account loop is awaited
(the last batch is written; nothing was acknowledged that is not on disk), conversations are
rebuilt once, the database is closed, and the process exits 0.

`process.on('SIGTERM')` was **measured** under gjsify 0.49.0 rather than assumed: gjsify's
process module delivers `SIGHUP`/`SIGINT`/`SIGTERM` through `GLibUnix.signal_add()` and the
handler runs on the JS thread. No shim, and none should be added at a version bump — the
handler is only reached while something pumps the main loop, which is what the CLI's
`GLib.MainLoop` is for.

### 3. Reconnect with backoff, and a terminal state for a device that is gone

A session that ends with an `error` in `follow` mode is a dropped socket, not a verdict: the
daemon reconnects, with exponential backoff from 5 s doubling to a 5-minute cap. A session
that lived longer than the cap counts as healthy and resets the backoff, so a network that
drops hourly does not spend the rest of the day waiting five minutes.

A device that was **logged out or unlinked** is the opposite: the credentials are gone and
every retry fails the same way. That is a terminal state and gets an explicit marker,
`DeliveryOutcome.loggedOut`, set by both receivers at the place where they already detect it
(Baileys' `DisconnectReason.loggedOut`; libsignal's `DeviceDelinked`/`RequestUnauthorized`).
The daemon stops that account, says so in one log line and does not retry. Guessing it from
the error text would be wrong in both directions: Signal also reports
`RequestUnauthorized` for a temporary condition, and a retried-but-dead account is a silent
data-loss machine.

Clock and sleep are injected, so the backoff is a function under test and not a second of
wall clock.

### 4. The lock is a lease in the index database (schema v6, additive)

One row per `(backend, account)`: the holder's pid, when it was last heard from, and **when the
lease expires**. **Both** the daemon and `curlew sync` take the lease before they connect an
account, refresh it while they receive, and drop it when they stop — a one-sided lock is no lock:
a `sync` in the middle of a WhatsApp catch-up (up to ten minutes) would still let a daemon join it.

The expiry is written by the **holder**: its heartbeat plus three of *its own* refresh intervals.
A taker only compares a time, so it cannot shorten somebody else's lease by refreshing more often
than the holder does — which is exactly what a window derived from the taker's own interval
allowed, and the reason a holder on a 100 s interval could be declared dead mid-interval.

Take, refresh and release are read-decide-write inside `BEGIN IMMEDIATE` with a busy timeout, so
two runs starting at once cannot both win: a deferred transaction would read "free" and both
would try to write, and SQLite does not run the busy handler for that upgrade. The lock was
measured cross-process on both runtimes, and a contender that runs out of patience is reported as
"not acquired" — a `sync` stands down, a daemon waits and takes the account when it is free.

One caveat the mechanism cannot remove: the heartbeat and the comparison are a **wall clock** on
both sides, so a step backwards (an NTP correction, a suspend/resume) can make a live lease look
expired for up to one interval. It is mitigated by the holder stopping itself after two refreshes
it could not perform, rather than waiting for a third party to notice.

`curlew sync` skips a delivery account with a fresh lease and reports it as *received by the
running daemon*. Not an error and not counted in `errors`/`failed`: nothing failed, the
messages are being received, and a `sync` that red-flags a working daemon trains the user to
ignore red flags.

A lease rather than a lock file, for three reasons: it is one transaction in the same database
as the data it protects, so there is no second file to place, secure or keep in sync; it
survives a crash by expiry instead of by a cleanup path that also has to survive a crash; and
it works identically on Node and GJS, where `flock`/`fcntl` locking is not something to assume.

### 5. Conversations: the same rebuild `sync` does, debounced

`rebuildConversations` runs after the writes, 30 s after the last written batch, and once on
stop — a burst of messages is one rebuild, not one per batch. It is the same rebuild with the
same address-book step `indexSync` performs; the address book is read once and the step is
extracted into a shared helper, because a second copy of the classifier's address book is a
second set of bugs.

**Addendum (2026-12-22).** The daemon writes chats only, and a full rebuild reads the whole mailbox
while nothing else in the process runs. So it does a full rebuild only when the people in the chats
changed since its last one (`chatPeersKey`), and else links the new messages to the participants that
are there (`relinkChats`). After a pull sync the full rebuild is left out as well when nothing it reads
changed: triggers on `messages` note every mail write by any process, and the few other inputs are
compared (`conversationsCurrent`). Both live in `createRebuilds`; each process starts with a full one.

**Addendum (2026-12-23).** The full rebuild that is left runs in a process of its own, the hidden
`curlew index rebuild` (`rebuildInChild`), for the daemon and for a window that receives by itself. The
caller stays responsive, and hands its address book over on stdin, because a new process waits up to
15 s for it. Where the child cannot start or fails, the rebuild runs in the caller as before. Others now
write while a rebuild reads, so `rebuildConversations` reads the stored rows before the local read
positions and edits, and writes only rows that differ from the stored ones.

### 6. Logs: one line per state change, and no content at all

State changes — account connected, a batch with its counts, a reconnect in N s, a logout, a
stop — go to stderr as single lines, where journald collects them. Counts, the backend name
and the account id only: never message text, chat titles, peer names or phone numbers. The
index holds other people's words; a log line is a file that gets copied, indexed and pasted
into a bug report, and the same rule as the index itself applies to it.

What makes the account id safe to log is an invariant of how it is derived, and it is the one
thing a future backend could break: a WhatsApp account id is the **LID** or the device's
registration id (`whatsapp-<LID|registrationId>`, `packages/whatsapp/src/login.ts`) and a
Signal account id is the **ACI** (`signal-<ACI>`, `packages/signal/src/accounts.ts`) — opaque
network ids, never a phone number and never a display name. A test pins the derivation with
realistic shapes (`app/tests/unit/core/daemon.test.ts`), because if it ever changed, every log
line this daemon writes would carry a phone number.

For the same reason a failure is logged by its **name and code** (`Error/ECONNRESET`,
`Error/401`) and never by its message: a Baileys or libsignal error can name what it was
talking to. The full message still reaches `error` in the final JSON, where a user asked for it.

### 7. systemd user unit, shipped in the repo

`contrib/systemd/curlew-daemon.service`, `Restart=on-failure`, `ExecStart` matching how the
README installs curlew (`gjsify run <repo>/app/dist/curlew.gjs.mjs daemon`) so the unit is
a copy of a command that already works. A user unit, not a system one: curlew reads
`$XDG_DATA_HOME` and GOA over the user session's D-Bus, so it must run as the user anyway.

## Consequences

- `receiveDeliveries` gains an `AbortSignal` and, in `follow` mode, concurrency; `catch-up`
  keeps its sequential shape, and every existing test keeps its shape too.
- `DeliveryOutcome` gains an optional `loggedOut`; a backend that does not set it reconnects.
- The store gains one table (schema v6) and no migration that rewrites a row — the index is
  irreplaceable for a delivery-only account and must not be rebuilt to add a table.
- `curlew sync` and the daemon are two writers to one index by design, and the lease is the
  only thing that keeps them apart. Anything else that connects a delivery account (a manual
  `sync` on a machine where the daemon runs, a second daemon in another session) must go
  through the same lease or be a bug.
- The daemon is the only curlew command that is expected to run for months: the reconnect
  backoff, the lease heartbeat and the debounced rebuild are the three places where that shows.
- `curlew sync` stays a complete command on its own. With the daemon running, a `sync` for
  mail, chat backends and the conversations is still exactly what it was; only the delivery
  accounts it skips change.

## References

- ADR 0001 §2 (the two sync models) and its consequences ("a daemon arrives with the first
  delivery-only backend") — [0001-multi-protocol-messenger.md](0001-multi-protocol-messenger.md)
- `packages/store/AGENTS.md` → "Delivered chats are the only copy"
- gjsify 0.49.0: `@gjsify/process` signals, measured on GJS 1.88.1

## Amendment (2026-11-14, the daemon owns the pull sync)

The decision above stands. It covered the **delivery-only** half of ADR 0001 §2 and left the
other half — mail and the server-archive chats — to `curlew sync`, started by a person or by
`contrib/systemd/curlew-sync.timer`. Both of those are a terminal, and a GUI-only install
(Flatpak, a phone, Windows, macOS) has neither: mail arrived when somebody remembered to ask
for it. Two additions, and a third thing that follows from them.

### 8. The running process runs the pull sync

The process that is already up owns the periodic `indexSync` — `curlew daemon` where the
platform has a background service, the window itself (`hostReceiveLoop`) where
`backgroundService` is `while-open`. The first pass runs 20 s after start, then every 15 min:
the same interval the timer unit used, because this replaces it, and not immediately because the
delivery connections and the follow loops are coming up in those same seconds and a mail sync of
several accounts holds the write path for minutes.

A constant in `app/src/core/lib/pull-sync.ts`, not a config key. The number that matters to a
person is "mail arrives by itself"; a key would be a second place to look when it does not.

A tick that arrives while the previous one is still running is **skipped, not queued** — a sync
of several mail accounts can outlast the interval, and a queue would collect ticks and then run
them back to back forever. The stop waits for a tick in flight, for the same reason §5's rebuild
is awaited: `db.close()` under a running sync takes the handle away mid-batch.

A timer counts only the time the device is awake, so a phone that slept all night fetched its mail
up to 15 minutes after it woke. Three signals therefore **nudge** the ticker (`sync-nudges.ts`):
logind's `PrepareForSleep`, the network coming back, and the keyring being unlocked. A nudge runs a
sync when the last one began more than one interval ago on the wall clock, or when it failed. It
never adds a sync to a recent good one, so a phone that wakes often does not sync more often. While
the keyring is locked, the window says so and offers to unlock it; Curlew never opens that prompt
by itself.

### 9. `indexSync` takes an index-writer lease

`indexSync` used to have one caller a person started by hand, so SQLite's own locking was the
whole story. It now has three that can be live on one machine at once: the daemon's tick, a
`curlew sync` typed in a terminal, and a `curlew-sync.timer` installed before §8 existed. Issue
#73's fix (a busy timeout on every connection, `BEGIN IMMEDIATE` for every transaction) makes
each *statement* wait its turn, which is not the same thing — a sync is thousands of statements
over minutes, so two runs would interleave batch by batch, fetch the same mail twice and race
each other's cursor updates.

The lock is §4's receive lease under a key no backend can take (`receive_leases` is keyed
`(backend, account_id)`; `'index'`/`'sync'` is not a backend), wrapped in `withIndexLease`.
A second mechanism was not needed: that lease is already a cross-process lock measured on both
runtimes, and it already survives a SIGKILLed holder by expiry rather than by a cleanup path.

It **never waits**. Every caller is on a timer or is a command a person can repeat, so a skipped
run costs at most one interval, while a queue of waiting syncs would pile up behind a ten-minute
WhatsApp catch-up and then all run at once. Whoever is second returns zero counts, `failed:
false` and `heldBy` — like §4's "received by the running daemon", not an error.

Two tickers in *one* process are not kept apart by this: they would hold the lease under the same
holder and both run. The window therefore starts the daemon action with `pullSync: null` and
keeps its own ticker.

### 10. Nothing to receive is idle, not an error

`curlew daemon` used to throw when no delivery backend was enabled and no chat account was
followed. That is the normal state of a fresh install and of every machine whose owner has only
mail: systemd showed the unit `failed`, the window showed "not running", and under §8 the
periodic sync would never have happened on exactly those machines. The run stays up instead,
until the signal — it owns the pull sync and it answers the session bus (access prompts,
`GetAccounts`). Adding the first account `try-restart`s the unit from the window, which picks it
up.

### Consequences

- `contrib/systemd/curlew-sync.timer` stays shippable and stays harmless on a machine that also
  runs the daemon: its `curlew sync` takes or loses the same lease as the tick. Setup is not
  changed to stop installing it, so an existing install keeps working after an update.
- `IndexSyncResult` gains an optional top-level `heldBy`; `curlew sync` prints one line for it.
- `DaemonParams` gains `pullSync` (`null` = none, for the in-window host), `pullSyncDelayMs` and
  `pullSyncIntervalMs`; the last two are short only in tests.
- `runDeliveryDaemon` no longer throws for an empty account set, so a caller that treated that
  throw as "misconfigured" now has to look at `DaemonResult.accounts` instead.
