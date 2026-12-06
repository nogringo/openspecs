# Roadmap

Built in order. SEO and link metadata come first, because they are the reason this
project exists. The database, the indexer and push notifications come last, because the
server rendering path does not need them: a loader can query relays directly from the
Node server with a short lived cache, which produces real HTML from day one.

## Lot 0, skeleton

- [x] pnpm monorepo, Biome, shared tsconfig, Vitest
- [x] React Router app in framework mode, Tailwind
- [x] Dockerfile, Compose, reverse proxy, deployed

## Lot 1, the event contract

- [x] `packages/nostr`: zod schemas for kind 30817, parsing, validation, naddr helpers
- [x] Relay reads: shared SimplePool, NIP-65 outbox, newest revision per coordinate
- [x] Tests against real kind 30817 event fixtures pulled from public relays

Testable without any UI. Everything downstream depends on it.

Read the existing schema, do not invent one. Where the UI needs something the schema does
not carry, derive it: the description comes from the first paragraph of the Markdown, not
from a `summary` tag, so it works on every document already published instead of only on
ours.

## Lot 2, SSR and SEO

- [x] Spec detail route: server loader querying relays, in memory LRU, `headers` with
      `s-maxage` and `stale-while-revalidate`
- [x] Server side Markdown rendering (remark, rehype, rehype-sanitize)
- [x] `meta` export: title, description, canonical, OpenGraph, Twitter card
- [x] JSON-LD `TechArticle`
- [x] Listing and home routes
- [x] npub canonical URLs, with NIP-05 and NIP-19 aliases redirecting 301

At the end of this lot, pasting a link into a chat renders a proper preview.

Do not set `clientLoader.hydrate = true` on content routes: it forces `HydrateFallback`
to render during SSR, which ships an empty skeleton to crawlers and defeats the point.

## Lot 3, link metadata

- [x] Dynamic OpenGraph images (satori, resvg) as a resource route, cached on disk
- [x] `sitemap.xml` and `robots.txt`
- [x] RSS and Atom feeds
- [x] oEmbed endpoint
- [x] Preview cards for external links cited inside specs
- [x] Author pages at the root, `/npub1...`, with their own card, feeds and
      sitemap entries, and every document linking to the key that signed it

Shippable here: read only, no accounts, no database, but properly indexed.

## Lot 4, identity and writing

- [x] NIP-07, NIP-46 and a key on this device, kept under a PIN when asked for
- [x] NIP-22 comments and replies, NIP-25 reactions with NIP-09 retraction
- [x] NIP-57 zaps, over WebLN, NIP-47 or an invoice the reader carries
- [x] Editor, publishing kind 30817
- [x] Notifications, read off the relays by the browser holding the key
- [ ] NIP-37 encrypted drafts
- [ ] Forks, NIP-32 approvals, NIP-84 highlights
- [ ] Event kinds read off the document: the editor offers the kinds its text cites
      (`kind 1059`, `"kind": 13`), named from the corpus, one click each. Offered rather
      than added, since citing kind 5 in passing is not defining it.

## Lot 5, the backend

- [x] Postgres, Drizzle, every event the server reads kept raw as jsonb, next to the
      columns a NIP-01 filter matches, NIP-09 deletions honoured. Parsed on read: no
      projection is stored until one is needed
- [x] Loaders reading from Postgres alongside the relays: the corpus restarts from it,
      and profiles, relay lists and discussions are served from it when the relays
      are slow, joined to what the relays still hold otherwise
- [x] Loaders that never ask a relay: a page is drawn from what this server holds, the
      corpus in memory and Postgres, and the relays are read by work in the background,
      on the server's own schedule. A request that comes in sends nothing out
- [ ] The Postgres path run end to end against a real Postgres, since it becomes the
      only source a page is drawn from
- [ ] Discussions read in the background for every document of the corpus: comments,
      reactions, zaps and the deletions aimed at them, then only what changed
- [x] The corpus walking the write relays of the authors it knows, not only the read
      relays
- [x] The profiles of who comments warmed alongside those of who writes
- [x] A document this server does not hold is a 404 that looks for it from the browser,
      and shows it when a relay has it
- [ ] NIP-05, avatars and link previews under the same rule

Any URL used to send queries out: an identifier made up on the spot cost a lookup on
every read relay and on the indexers, and a crawler walking the sitemap became traffic
on relays this site does not run. A relay that throttles this server breaks the corpus
walk too, and every page is drawn from it.

- [x] Versions archived as kind 1349 snapshots and documents copied to mirrors by a
      background job, which replaced the Dart crawler
- [x] Full revision history, read from the kind 1349 snapshots that job archives and
      the revisions relays served, so it is a projection of events rather than server
      only state
- [ ] Meilisearch
- [ ] Web Push, which reaches a reader whose tab is closed. The list itself is
      already in Lot 4: what a server adds is the knock on the door, not the news.
