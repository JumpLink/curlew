# Fediverse privacy rules

Direct messages in the Fediverse are **not end-to-end encrypted** ([ADR 0029](../adr/0029-the-fediverse-is-a-protocol.md)): the operators of the sender's and of every recipient's server can read them. The manifest says `e2ee: false`, and no text may suggest otherwise.

## Reading writes nothing

A sync is only ever handed a `FediverseApi` (`packages/fediverse/src/api.ts`), which has no method that changes anything on the server. A test looks at the method of every request. What writes is in `write-api.ts` and is made in `openSender` alone, behind a `fediverse.send` permit. It has no parameter for the visibility of a status: it writes direct ones and nothing else.

## An @ is an address

Whoever a direct status mentions gets it, also in the middle of a sentence. So `FediverseSender` refuses a text that names somebody outside the chat, looks up every recipient first, and compares the people of the server's answer with the chat. A message that names others is deleted at once and reported as not sent. An edit keeps the names, because leaving one out takes the message away from that person.

## Marking a chat as read

Tells the account's own server and nobody else; the API has no read receipts. It follows the setting for syncing the read state.

## The access token goes to one server

Only requests to the account's own server carry it. A redirect is an error there, a `Link` header to another host is ignored, and media is fetched without it: a picture in a direct message is a public address that anybody who knows it can open. A login error names the server and the HTTP status, never a response body, which may quote a message.

Live updates come over a socket on the host the server names for it, which may be another one of the same operator. Only an encrypted address counts, and the token goes in as the subprotocol, never into the address, which servers and proxies write to their logs.

The sign-in asks for single permissions. GoToSocial is the exception: it opens that socket only to a login that may read everything (`read`), so Curlew asks for that there. It still reads only accounts, statuses, notifications and conversations.

The token stays in the account's secret file, with the app registration it was issued to. Removing the account revokes it on the server, except for a token the person made there.

## Signing in

The password is typed on the server's own page in the browser and never reaches curlew. The browser comes back to a server on `127.0.0.1` that lives for that one sign-in, and only an answer with the right `state` counts.

## Live updates

The socket listens to `user:notification` and `direct`, never to `user`, which would bring the whole home timeline along. What it says is only a wake-up: the read-only sync fetches the messages.

## Files

A file is fetched over `https:` from a public host or from the account's own server, and every redirect is checked again.

A description the person writes for a picture goes to the server with it and is as readable as the picture. One that came with a received file is kept in the index.

## Deletions

A full scan asks the server by id for messages it no longer finds (`probeRetracted`, at most 40 per run) and removes what it answers with 404 or 410. While the background service follows the account, a deletion the server announces is applied within seconds.
