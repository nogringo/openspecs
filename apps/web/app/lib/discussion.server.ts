import {
  COMMENT_KIND,
  type DiscussionPointer,
  fetchDiscussionEvents,
  gatherDiscussion,
  type NostrEvent,
  toCoordinate,
} from "@openspecs/nostr";
import { createLoadCache, freshOrKept, withDeadline } from "./cache.server";
import type { KnownDiscussion } from "./discussion";
import { mentionedKeys } from "./mention";
import { loadAuthors } from "./profile.server";
import { FRESH_MS, STALE_MS } from "./specs.server";
import { storedEvents } from "./store.server";

/** Long enough for an answer that is usually already cached, short enough not to be felt. */
const DEADLINE_MS = 1000;
/** What is left of it for the names, which the browser can still fill in. */
const MIN_AUTHORS_MS = 200;

/**
 * Keyed on the revision, since its id is one of the things asked for. Served
 * stale while the relays are asked again behind it: the browser keeps the
 * conversation live from there, so a comment newer than this is a moment away.
 */
const cache = createLoadCache<NostrEvent[]>({ max: 500, ttlMs: FRESH_MS, staleMs: STALE_MS });

const keysOf = (events: NostrEvent[]): string[] => [
  ...new Set(
    events
      .filter((event) => event.kind === COMMENT_KIND)
      .flatMap((event) => [event.pubkey, ...mentionedKeys(event.content)]),
  ),
];

/** The same passes the relays are put through, asked of what this server kept. */
const storedDiscussion = (pointer: DiscussionPointer): Promise<NostrEvent[]> =>
  gatherDiscussion(pointer, async (filters) =>
    (await Promise.all(filters.map(storedEvents))).flat(),
  ).catch(() => []);

const unionOf = (...found: NostrEvent[][]): NostrEvent[] => [
  ...new Map(found.flat().map((event) => [event.id, event])).values(),
];

/**
 * The conversation about a document, read by this server's relay connections,
 * which are already open, rather than by the reader's, which are not, and joined
 * to what this server kept, which holds what a relay has since dropped. When the
 * relays take longer than the deadline, what was kept is served alone: the
 * browser reads the relays itself from there, and the work started here still
 * fills the cache for the next reader. Null when there is nothing to serve.
 */
export const loadDiscussion = async (page: {
  pubkey: string;
  identifier: string;
  eventId: string;
}): Promise<KnownDiscussion | null> => {
  const started = Date.now();
  const coordinate = toCoordinate(page);
  const pointer = { coordinate, specEventId: page.eventId };
  const kept = storedDiscussion(pointer);
  const live = cache
    .get(page.eventId, () => fetchDiscussionEvents(pointer))
    .catch((): null => null);
  const events = await freshOrKept(
    Promise.all([live, kept]).then(([found, held]) =>
      found === null && held.length === 0 ? null : unionOf(found ?? [], held),
    ),
    kept.then((held) => (held.length === 0 ? null : held)),
    null,
    DEADLINE_MS,
  );
  if (events === null) return null;

  const left = Math.max(MIN_AUTHORS_MS, DEADLINE_MS - (Date.now() - started));
  const authors = await withDeadline(loadAuthors(keysOf(events)), {}, left);
  return { coordinate, events, authors };
};
