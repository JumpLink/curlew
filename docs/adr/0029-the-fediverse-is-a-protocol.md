# ADR 0029 — the Fediverse is a protocol over the Mastodon client API

- **Status:** Proposed (2026-12-11). Decided by Pascal in chat as a direction; details open.
- **Scope:** `@curlew/fediverse` (new), `@curlew/protocol` (a post kind, if needed), `app` (registry,
  account dialog, conversation view), `docs/guide/protocols.md`.
- **Builds on:** [ADR 0001](0001-multi-protocol-messenger.md) (a backend per network),
  [ADR 0004](0004-sending-and-writing-granted-per-capability.md) (writes behind a grant),
  [ADR 0010](0010-attachments-across-protocols.md) (media in both directions),
  [ADR 0021](0021-pending-confirmed-and-failed-sends.md) (pending sends).

## Context

Pascal wants free and open protocols (XMPP, Matrix, Delta Chat, the Fediverse) supported more
strongly and more prominently than the closed ones. The Fediverse is the one Curlew lacks. His
account lives on a GoToSocial instance; other targets are Mastodon and Pixelfed, which speak the
same client API.

The Mastodon client API is the common ground. Mastodon, GoToSocial and Pixelfed all implement most
of it: OAuth app registration, `/api/v1/statuses`, `/api/v1/timelines/home`,
`/api/v1/notifications`, `/api/v1/media` and the streaming socket. A direct message is a status with
visibility `direct`; the server groups such statuses into **conversations**.

## Decision

1. **One backend, `fediverse`, over the Mastodon client API.** No ActivityPub server-to-server
   implementation. The instance does federation; Curlew is a client. One account is one login on one
   instance. The first accounts supported are Mastodon, GoToSocial and Pixelfed; other servers that
   speak the API work if they pass the contract tests.

2. **Login by OAuth authorization code.** Curlew registers itself as an app at the instance
   (`POST /api/v1/apps`, redirect to the out-of-band page or a loopback address), the person authorises
   in their browser, and Curlew stores the token in the keyring like every other secret. No password
   ever passes through Curlew. The account dialog offers a second way where the instance allows it:
   a personal access token pasted by the person.

3. **Direct messages are conversations.** A conversation (a chain of statuses between the same
   people) is presented like a group (ADR 0026's model): one thread, participants as members. A
   message is sent as a `direct` status that mentions every recipient; Curlew inserts the `@mention`
   itself and hides leading mentions in the bubble. A reply goes to the newest status of the chain.

4. **Media both ways, with alt text.** Upload by `/api/v2/media` and attach to the status. Alt
   text is part of the send path and the composer asks for it, because descriptions matter on the
   Fediverse. Incoming media is stored like every other backend's (ADR 0017 thumbnails).

5. **Public posting is a second capability.** Beyond direct messages, the backend can post publicly
   (visibility `public`, `unlisted`, `private`). It is gated by its own grant, `fediverse.post`,
   because a public post is not a message. The default is `direct`. A person's own timeline posts are
   not forced into chats.

6. **The home timeline is read-only and separate.** The first version has no timeline view in the chat
   list. It adds a read-only view of the home timeline and notifications as a place of their own, so
   the chat list stays chats. Interaction (boost, favourite, reply to a public post) follows later.

7. **Reactions and edits.** A favourite is the reaction (a single heart) where the server has no
   emoji reactions; GoToSocial and Mastodon 4.5+ may offer them, and the manifest reports what the
   server says it can. Editing a status uses `PUT /api/v1/statuses/:id`. Delete for everyone uses
   `DELETE`.

8. **Live updates through the streaming socket**, with polling as the fallback, as in every delivery
   backend. The daemon's follow mode owns the connection.

9. **A merged contact's Fediverse route.** Proposal: only the newest one-to-one chain with that
   person counts as the Fediverse route in a merged row. Older chains stay reachable from the
   profile view. This is open for Pascal's decision.

10. **Free protocols first in the account dialog and in onboarding.** XMPP, Matrix, Delta Chat and the
    Fediverse are listed above the closed networks, with a short sentence on what "free" means
    here. The closed networks stay supported and are not hidden. This part is independent of the
    backend and can land first.

## To verify before building

- GoToSocial's support for `/api/v1/conversations` and for direct visibility in the streaming
  socket. Test against the instance Pascal uses; do not assume it from the documentation alone.
- Whether Pixelfed's DMs use the Mastodon API or its own. Pixelfed's direct messages differ and may
  need their own path; if so, it is a separate backend module behind the same manifest.
- Rate limits and the app registration policy of each server.

## Consequences

- A new package, a manifest, grants (`fediverse.send`, `fediverse.post`), a Flatpak network
  permission that already exists, and gettext strings with German from the first one.
- A public post has more reach than a chat message. The composer shows the visibility in plain words,
  and an agent cannot post publicly without the explicit grant.
- Tests: a fake server for the API contract (OAuth, statuses, conversations, media, streaming);
  nothing real in CI. Live checks go against the person's own instance, with synthetic content.
