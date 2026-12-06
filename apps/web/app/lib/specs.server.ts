import { highlighter } from "@openspecs/markdown";
import type { NostrEvent } from "@openspecs/nostr";
import { type Spec, type SpecKindRef, specPath, toNpub } from "@openspecs/nostr";
import { createLoadCache, withDeadline } from "./cache.server";
import { corpus, FIRST_WALK_MS, hasTag } from "./corpus.server";
import { relativeHrefFor } from "./relative-href";
import { type SpecPage, toPage } from "./spec-page";

export type { SpecPage };

/**
 * The event travels with the page through the cache but never into a loader's
 * payload: the page needs the rendered document, and only the routes that serve
 * the event itself need its 15 kilobytes of JSON.
 */
export type CachedSpec = { page: SpecPage; event: NostrEvent };

/** Keyed on the revision, which never changes, so nothing here expires but by room. */
const rendered = createLoadCache<CachedSpec>({ max: 500, ttlMs: Number.POSITIVE_INFINITY });

const render = (spec: Spec, held: Spec[]): CachedSpec => ({
  page: toPage(spec, { highlight: highlighter, relativeHref: relativeHrefFor(spec.pubkey, held) }),
  event: spec.event,
});

const corpusRead = (): Promise<void> => withDeadline(corpus.start(), undefined, FIRST_WALK_MS);

/** Any revision, the live one or one it replaced. */
export const renderSpec = async (spec: Spec): Promise<CachedSpec> => {
  const held = corpus.specs();
  // Not kept before the corpus is read whole: its links would miss what is not read yet.
  if (held === undefined) return render(spec, []);
  return rendered.get(spec.event.id, async () => render(spec, held));
};

/**
 * The revision the corpus holds, and nothing else: a document it does not hold
 * is a 404, and the reader's browser looks for it on the relays.
 */
export const loadSpec = async (pubkey: string, identifier: string): Promise<CachedSpec | null> => {
  await corpusRead();
  const spec = corpus.spec(pubkey, identifier);
  return spec === undefined ? null : renderSpec(spec);
};

export type SpecCard = {
  path: string;
  title: string;
  summary: string;
  pubkey: string;
  npub: string;
  identifier: string;
  status: string | null;
  kinds: SpecKindRef[];
  topics: string[];
  publishedAt: number;
  revisedAt: number;
};

export const toCard = (spec: Spec): SpecCard => ({
  path: specPath(spec),
  title: spec.title,
  summary: spec.summary,
  pubkey: spec.pubkey,
  npub: toNpub(spec.pubkey),
  identifier: spec.identifier,
  status: spec.status,
  kinds: spec.kinds,
  topics: spec.topics,
  publishedAt: spec.publishedAt,
  revisedAt: spec.createdAt,
});

export type SpecFilter = {
  /** A `t` tag, matched exactly as a relay matches it, whichever of the two answers. */
  topic?: string;
  /** A `k` tag: the event kind a document is about. */
  kind?: number;
  /** A hex key. Asking for one author's documents is also what turns the outbox on. */
  author?: string;
};

/**
 * A blank document parses, because its author may simply not have written it
 * yet, and so does one overwritten with "(removed)", but nothing worth reading
 * is behind either. Listings are where that line is drawn, rather than
 * returning a short page of placeholders.
 */
const listingOf = (specs: Spec[], filter: SpecFilter, limit: number): SpecCard[] =>
  specs
    .filter(
      (spec) =>
        !spec.isStub &&
        (!filter.topic || hasTag(spec, "t", filter.topic)) &&
        (filter.kind === undefined || hasTag(spec, "k", String(filter.kind))) &&
        (!filter.author || spec.pubkey === filter.author),
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit)
    .map(toCard);

/**
 * Read off the corpus, which holds everything the read relays and the authors'
 * own relays would answer, and more than a `limit` lets them. Empty while a
 * server that kept nothing is still on its first walk.
 */
export const loadSpecs = async (filter: SpecFilter = {}, limit = 30): Promise<SpecCard[]> => {
  await corpusRead();
  return listingOf(corpus.specs() ?? [], filter, limit);
};

/** How far down a listing can be paged. */
export const LISTING_WINDOW = 500;

/** The whole shelf, unpaged: the page, its card and its feeds each count what the key signed. */
export const loadAuthorSpecs = (pubkey: string): Promise<SpecCard[]> =>
  loadSpecs({ author: pubkey }, LISTING_WINDOW);

/**
 * Everything the corpus holds, with no window: nothing here is paged. The first
 * walk is waited for whole, since a sitemap drawn before it ends is a short one.
 */
export const loadAllSpecs = async (): Promise<SpecCard[]> => {
  await corpus.start();
  return listingOf(corpus.specs() ?? [], {}, Number.POSITIVE_INFINITY);
};
