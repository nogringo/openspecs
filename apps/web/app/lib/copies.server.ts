import { type Spec, toCoordinate } from "@openspecs/nostr";
import { createLoadCache } from "./cache.server";
import { compareSelected, type KnownCopies, selectCopies } from "./copies";
import { corpus, hasTag, REFRESH_MS } from "./corpus.server";
import type { CachedSpec } from "./specs.server";

/**
 * Keyed on the revision, since the margin marks are measured against its text,
 * and kept as long as the corpus goes between two walks.
 */
const cache = createLoadCache<KnownCopies>({ max: 500, ttlMs: REFRESH_MS });

/** The same two questions `fetchCandidates` asks the read relays, asked of the corpus. */
const candidatesOf = (known: Spec[], shown: { pubkey: string; identifier: string }): Spec[] => {
  const coordinate = toCoordinate(shown);
  return known.filter(
    (spec) => hasTag(spec, "d", shown.identifier) || hasTag(spec, "a", coordinate),
  );
};

const findCopies = (known: Spec[], { page, event }: CachedSpec): KnownCopies => {
  const candidates = candidatesOf(known, page);
  const copies = selectCopies(candidates, page);
  if (copies.length === 0) return { eventId: page.eventId, copies, spots: [], standings: {} };
  const { spots, standings } = compareSelected(candidates, copies, {
    content: event.content,
    title: page.title,
    npub: page.npub,
    identifier: page.identifier,
  });
  return { eventId: page.eventId, copies, spots, standings };
};

/**
 * Who else has written this document and where their copies differ, so the page
 * arrives with them rather than growing them after paint. Null while the corpus
 * has not been read: the browser asks the relays itself then.
 */
export const loadCopies = async (cached: CachedSpec): Promise<KnownCopies | null> => {
  const known = corpus.specs();
  if (known === undefined) return null;
  return cache.get(cached.page.eventId, async () => findCopies(known, cached)).catch(() => null);
};
