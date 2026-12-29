# ADR 0029 — the Fediverse is a protocol over the Mastodon client API

- **Status:** Proposed (2026-12-11). Decided by Pascal in chat as a direction; details open. Checked against a
  real GoToSocial on 2026-12-28, which changed points 2, 3, 7, 8 and 9 (see [Verified](#verified)).
  Pascal agreed to one chat per set of people (points 3 and 9) on 2026-12-29.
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
same client API (Pixelfed not for direct messages, see [below](#pixelfed-has-its-own-direct-messages)).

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
   a personal access token pasted by the person. Curlew asks only for the scopes it uses, checks
   `state`, sends a PKCE challenge without relying on it, and revokes the token when the account is removed.

3. **A chat is a set of people, not a chain of statuses.** All direct statuses between the same people
   are one chat: with one other person a one-to-one chat, with several a group (ADR 0026's model). The
   server's own conversations are only a source of messages. They are per chain *and* per set of people, so
   one person who writes three times without replying would be three chats. A message is a `direct`
   status that mentions every recipient; Curlew inserts the `@mention` itself and hides leading mentions
   in the bubble. It replies to the newest status of the chat, so other clients show one thread.
   **A mention is the only address.** A name the server does not know is no error: the status is saved and
   reaches nobody. Curlew resolves every recipient before sending and compares the `mentions` of the answer
   afterwards; if one is missing, the send has failed and says so.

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
   emoji reactions; the manifest reports what the server says it can. Editing a status uses
   `PUT /api/v1/statuses/:id`; Curlew keeps the mentions in the edited text, because removing one withdraws
   the message from that person. Delete for everyone uses `DELETE`.

8. **Live updates through one streaming socket** that subscribes to `user:notification` and `direct` (not to
   `user`, which carries the whole home timeline), with polling as the fallback, as in every delivery
   backend. The daemon's follow mode owns the connection. Not every change is pushed (some edits, a withdrawn
   favourite). The list of conversations, which every catch-up reads, holds the newest status of each chain in
   full, so an edit of one of those shows within a few minutes. Any other quiet change shows with the chain's
   next message.

9. **A merged contact's Fediverse route is the one-to-one chat with that person.** Point 3 leaves only one, so
   there is no chain to choose.

10. **Free protocols first in the account dialog and in onboarding.** XMPP, Matrix, Delta Chat and the
    Fediverse are listed above the closed networks, with a short sentence on what "free" means
    here. The closed networks stay supported and are not hidden. This part is independent of the
    backend and can land first.

## Verified

Checked on 2026-12-28 against GoToSocial 0.22.6 in a local container, with three made-up users and no
federation. Not checked: two instances talking to each other, and Pascal's own instance.

| Question | Result |
|---|---|
| `GET /api/v1/conversations` | Works, with paging by `Link` header, mark-read and hiding (`DELETE` keeps the statuses). |
| What is one conversation? | One chain with one set of people. A status that replies to nothing opens a new one; a reply in a group that mentions only one person opens another. |
| Streaming | `direct` sends `conversation` and `delete`. `user` sends `notification`, and `update` for own statuses written in another client. One socket can subscribe to several streams; the first has to be in the address, one of two subscribed right after opening was lost. |
| Streaming without `user` | `user:notification` and `direct` announce messages, edits by the other side, favourites and deletions (public posts of others too). Own messages written in another client are not announced. Checked 2026-12-29. |
| Scopes for streaming | GoToSocial answers `403` unless the login has the full `read` scope. Mastodon's source accepts `read:notifications` and `read:statuses`. |
| Edits | The author gets `status.update`. The recipient got nothing as long as they had not reacted to the status, and an `update` notification after they had. The list of conversations has the new text at once (checked 2026-12-29). An edit without the mention makes the status unreadable for them (`404`). |
| Direct messages from strangers | Mastodon (5.0.4) holds them back by default: in no conversation, not in the plain notifications, not on the socket. `GET /api/v1/notifications/requests` lists the people, `include_filtered=true` the messages. The author sees nothing of it. GoToSocial has no such list (`404`). Curlew shows them as chats, except from accounts the server marks `limited`. Checked 2026-12-29. |
| A deletion on Mastodon | Only on the `user` stream. When the newest status of a conversation is gone from the list, Curlew asks the server about it by id; others leave with a full scan. |
| Favourite | Pushed to the author; taking it back is not. No emoji reactions. |
| Unknown recipient | `200`, with an empty `mentions`. Nobody gets the message. |
| `Idempotency-Key` | Ignored: the same key made two statuses. After an unclear send, look at one's own newest statuses before trying again. |
| `@name` inside the text | Addresses that person as well, wherever it stands; not inside a link or a mail address. |
| A status that names nobody | Is saved, but is in no conversation: a note to oneself cannot be read back as a chat. |
| Edit without `media_ids` | Drops the attached files. |
| Media | Images, audio and video, at most 6, 40 MB each, alt text up to 1500 characters. A PDF is refused (`422`). |
| Who can read it | Not end-to-end encrypted, so the operators of the servers involved can read it. The URL of an attached picture opens without a login. |
| Login | Code flow works out-of-band and with a loopback address; `state` comes back. PKCE is ignored: a wrong verifier got a token. |
| Scopes | Narrow scopes are enforced. `read:accounts read:statuses read:search read:notifications write:statuses` was enough to list conversations, find people and send; `write:media`, `write:conversations` and `write:favourites` were granted but not tried on their own. |
| Server name | A server may run under another name than its handles. GoToSocial then gives the host as `domain` and the name in handles as `account_domain`. |
| Sign out | `POST /oauth/revoke` works form-encoded; as JSON it answers `400`. |

### Pixelfed has its own direct messages

Read in the source on 2026-12-28 (branch `dev`, `a1c3a93f`); nothing was run. The refusal and the controller of the
own API are also in release v0.15.2.

- `POST /api/v1/statuses` with `visibility: direct` is refused: `400`, "Direct visibility is not available."
- `GET /api/v1/conversations` exists, with mark-read and delete, but leaves out groups unless
  `include_groups` is set. The rest goes through an own API below `/api/v1.1/direct/conversations`: create
  with `recipient_ids`, read and send messages, mark read, delete an own message, accept a request, mute, hide, leave.
- A conversation there **is** a set of people (`participants_hash`), as in point 3. Groups have at most 10 people
  by default, a message 2000 characters and 4 media.
- A first message to someone can be a *request* the recipient has to accept.
- The checks ask for the scopes `read` and `write`, not for the narrow Mastodon names.
- The API routes show no stream for direct messages, so Curlew polls.

So Pixelfed needs its own module for direct messages behind the same manifest. Login, media and posts stay
shared. It comes after GoToSocial and Mastodon.

## To verify before building

- Federation: the same checks between two instances, and Mastodon as the other side.
- Pixelfed's own API against a running instance.
- Rate limits and the app registration policy of each server (switched off in the local check).

## Consequences

- A new package, a manifest, grants (`fediverse.send`, `fediverse.post`), a Flatpak network
  permission that already exists, and gettext strings with German from the first one.
- A public post has more reach than a chat message. The composer shows the visibility in plain words,
  and an agent cannot post publicly without the explicit grant.
- Tests: a fake server for the API contract (OAuth, statuses, conversations, media, streaming);
  nothing real in CI. Live checks go against the person's own instance, with synthetic content.
