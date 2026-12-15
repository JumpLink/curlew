# Desktop notifications for chat messages

The daemon is the only process that always runs, so it notifies; the window need not be open.

## What notifies

- Chats only. A mailbox is not a conversation, and the first sync of one would bury the desktop.
- Incoming, unseen messages that are not notices, with `sent_at` at or after the daemon's start
  (`NoticeState.since`). A backlog catch-up is silent.
- Journal rows (ADR 0007) tell the daemon which chats changed; `planNotices` reads those chats and
  remembers the newest announced message per chat, so nothing is announced twice.

## What it says

`config.ui.notifications`: `preview` (default) shows the last three lines, prefixed with the
sender in a group; `sender` shows a count or "New message" and never the text; `off` shows
nothing. A message with no text reads "Sent an attachment". More than four chats in one poll
become one "N more chats have new messages" summary.

## Transport

`message-notifications.ts` has two drivers behind one `NoticeSink`, chosen by whether the process
runs in a sandbox (`/.flatpak-info`, `FLATPAK_ID`). The caller never knows which.

Outside a sandbox it talks to `org.freedesktop.Notifications`: one notification per chat,
replaced through `replaces_id`, hints `desktop-entry` and `category=im.received`, default action
"Open". Clicking calls `org.freedesktop.Application.ActivateAction('open-conversation', [id])` on
`eu.jumplink.curlew`; with no window running it launches the desktop entry with
`CURLEW_WINDOW_OPEN=<id>`.

Inside a sandbox it calls the Notification portal (`AddNotification`, the chat id as the
notification id, so a busy chat is replaced in place). The portal reports a click to the application
id, so the window takes `open-conversation` itself and the daemon forwards nothing. Both drivers are
exercised against a fake service by `gjsify run test:notifications-dbus`; the portal one has not run
inside a real Flatpak yet.

Access prompts (`access-notifications.ts`) follow the same split. The portal driver sends four
buttons without an `app.` prefix and reads the answer from `ActionInvoked`. The portal reports no
close, so an unanswered prompt is a timeout refusal after two minutes. `gjsify run test:access-dbus`
covers both drivers against fakes.

A click on the prompt's text (the `default` action; `default-action` in the portal) answers
nothing: it runs the window's `show-access-prompt` action, or starts the window with
`CURLEW_WINDOW_ACCESS=1`, and the window asks the same question as an `Adw.AlertDialog`. The
daemon keeps the open questions in memory (`access-window-prompt.ts`): a focused window reports
`AccessShown` and the notification is skipped, otherwise it appears after 1.5 s. The first answer
wins and cancels the other side. See the addendum to ADR 0009.

The default sink exists only for the user's own index (`dbPath` unset); tests get none, so
synthetic messages never reach a real server.

## Known gaps

- The daemon does not know whether the window is focused. It relies on the window marking messages
  seen, so a message read at once can still flash a notification.
- The desktop entry is not `DBusActivatable` yet; a cold start goes through the launch fallback.
