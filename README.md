# Open Specs

A place to write, publish and discover technical specifications, built on Nostr.

Any protocol, format or convention can be published here. Nostr is the identity and
storage layer, not the subject matter: documents are ordinary Nostr events, signed by
their author and stored on relays. No account is issued by this project and no content is
owned by it.

## Design principles

**Relays are the source of truth. The backend is an accelerator, never a dependency.**

The server renders pages, indexes content and serves search, but every document lives on
relays as a signed event. If this project's servers disappear, nothing goes with them:
the documents stay on relays under their authors' signatures, any client that reads kind
30817 can still show them, and anyone can copy them elsewhere, from the rebroadcast
button on a page or by running this app with mirrors of their own.

Two rules follow from this, and they are load bearing:

1. **No server writes.** Every mutation is a Nostr event signed in the browser and
   published straight to relays. There is no `action` export anywhere in the app. What
   the backend can publish, when its operator asks for it, is copies of what authors
   already signed: see [Keeping documents alive](#keeping-documents-alive).
2. **No server-only state.** Anything that matters (approvals, forks, status, revisions)
   must exist as a Nostr event. The database is a recomputable projection, never an
   origin.

## SEO is a feature, not a finishing touch

The main gap Open Specs closes is discoverability. Pages are server rendered so that
crawlers and link unfurlers see real HTML, with per-document metadata, dynamic OpenGraph
images, JSON-LD, a sitemap and feeds.

Canonical URLs are built on npub rather than NIP-05, because an npub is the identity
itself: it cannot expire and cannot be reassigned by a domain owner.

```
/spec/npub1.../custom-xyz-events      canonical
/spec/alice@example.com/custom-xyz-events   301 to the canonical form
/naddr1...                             301 to the canonical form
```

An author is one of those URLs too, at the root of the site rather than under a
heading of this project's choosing, because an npub is the identity itself and not a
category a site files someone under. Nothing else can sit there: every path this app
serves is a word, and no npub is one.

```
/npub1...                              the author, and everything they signed
/alice@example.com                     301 to the canonical form
/nprofile1...                          301 to the canonical form
```

## Event schema

A specification is an addressable event of kind `30817`, holding Markdown in `content`,
identified by its `d` tag. Discussion, curation and annotation reuse standard NIPs rather
than inventing anything: NIP-22 comments, NIP-32 labels, NIP-84 highlights and NIP-37
encrypted drafts.

Nothing in the schema is Nostr specific. A spec about Nostr declares the event kinds it
covers with `k` tags; a spec about anything else simply omits them. Both are ordinary
events, and any client can read either.

This schema is read as it already exists rather than redefined here. Anything the
interface needs that the schema does not carry is derived from the document itself
instead of being mandated as a new tag.

## The discussion belongs to everyone rendering it

Two other sites render these documents, [nostrhub.io][nostrhub] and [better-nips][], and
both carry the conversation about them. A comment written here appears there, and theirs
appears here, because the events are the same events: NIP-22 comments, NIP-25 reactions
and NIP-57 zaps, in the exact shape those two already publish.

The reader signs in a browser extension, a remote signer or with a key kept on this
device, and every event goes from their browser straight to relays. This project holds no
account and signs nothing.

[nostrhub]: https://nostrhub.io
[better-nips]: https://github.com/formstr-hq/better-nips

## Stack

React Router (framework mode) for SSR, TypeScript, Tailwind, Postgres. A request never
reaches a relay: pages are drawn from the corpus the server keeps in memory and from
Postgres, and work in the background reads the relays every minute. Meilisearch and a
relay indexer arrive later, once there is something to gain from them.

## Development

```sh
pnpm install
pnpm dev
```

| Command            | Description                        |
| ------------------ | ---------------------------------- |
| `pnpm dev`         | Dev server with HMR                |
| `pnpm build`       | Production build                   |
| `pnpm start`       | Serve the production build         |
| `pnpm typecheck`   | Type check every workspace package |
| `pnpm test`        | Run tests                          |
| `pnpm lint`        | Lint and format check              |
| `pnpm format`      | Apply lint and format fixes        |

## Deployment

Every push to `main` publishes a multi-architecture image to
`ghcr.io/nogringo/openspecs/web`, but only after CI has started that image and read its
response, so a container that does not boot or does not server render never ships.

The compose file is the app listening on loopback, with no proxy of its own, so it drops
into whatever stack you already run, and the Postgres it keeps relay events in. Set
`OPENSPECS_DB_PASSWORD` in `.env` before the first start:

```sh
cd infra
cp .env.example .env
docker compose up -d
```

The database is what lets the server start from the documents it already knew, and keep
the ones relays dropped, and where pages read names and relay lists from. It is never
waited on for long: should it stop answering, pages are drawn from the corpus in memory
alone. In development, with no `DATABASE_URL`, the
app opens PGlite in `apps/web/.data/` instead, so nothing needs installing. After a change
to `apps/web/app/lib/schema.server.ts`, `pnpm --filter @openspecs/web db:generate` writes
the migration, which the app applies when it starts.

Point your existing reverse proxy at `127.0.0.1:3000`, or set `OPENSPECS_BIND` to publish
the port elsewhere. If the host has no proxy, an overlay adds Caddy with automatic TLS:

```sh
docker compose -f docker-compose.yml -f docker-compose.caddy.yml up -d
```

To build from this checkout instead of pulling the published image, overlay the build
definition the same way:

```sh
docker compose -f docker-compose.yml -f docker-compose.build.yml up --build
```

## Keeping documents alive

A document lives exactly as long as some relay keeps it, and no relay owes anyone
that. Name relays in `OPENSPECS_MIRRORS` and the app copies to them what they lack, in
the background, every five minutes. Copying needs no key and no account: a document
carries its author's signature, and every relay checks it. A corpus copied by many
operators is one none of them can decide to drop.

Copying keeps documents alive but not their history: a document is an addressable
event, relays keep one revision of one, and an edit erases what it said before.
Given a key in `OPENSPECS_ARCHIVIST_KEY`, the app also archives, in the sense of
[kind 1349][snapshots]: each revision it reads is wrapped in a regular event, which
relays keep. The key signs the wrapper and proves only who archived a version, since
the document inside keeps its author's own signature.

Both are empty by default, and then the app publishes nothing. Two things are never
copied or archived: a document its author deleted, and the specifications mirrored from
git, which only the importer publishes.

[snapshots]: https://openspecs.uid.ovh/spec/npub1kg4sdvz3l4fr99n2jdz2vdxe2mpacva87hkdetv76ywacsfq5leqquw5te/replaceable-event-snapshots

## The relay

The app is also a Nostr relay, at its own address over a websocket, served from the same
database as the pages. Anyone can read everything it holds. It takes specifications, and
what refers to one it holds: comments, reactions, zap receipts, reports, snapshots and
deletion requests. Profiles, relay lists, mute lists and media server lists are taken
from any key, and removed after a week if the key wrote nothing else. What it takes is
on the pages at once, with no relay to wait for.

Its limits are in its NIP-11 document, which `OPENSPECS_RELAY_PUBKEY` adds a contact
key to. Behind a proxy, it counts connections and rates by the last address in
`X-Forwarded-For`, which it believes only from a proxy on the same machine or private
network.

## Layout

```
apps/web        React Router app, server rendered
apps/importer   publishes the specifications that live in git
packages/       shared contracts and implementations (from lot 1 on)
infra/          Docker Compose, reverse proxy
```

See `ROADMAP.md` for what is built and in which order.
