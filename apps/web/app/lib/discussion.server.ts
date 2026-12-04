import {
  COMMENT_KIND,
  type DiscussionPointer,
  gatherDiscussion,
  type NostrEvent,
  toCoordinate,
} from "@openspecs/nostr";
import { withDeadline } from "./cache.server";
import type { KnownDiscussion } from "./discussion";
import { mentionedKeys } from "./mention";
import { loadAuthors } from "./profile.server";
import { storedEvents } from "./store.server";

/** Short enough not to be felt should the database stall. */
const DEADLINE_MS = 1000;
/** What is left of it for the names, which the browser can still fill in. */
const MIN_AUTHORS_MS = 200;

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

/** A comment this server holds is one a page shows, with a link to whoever signed it. */
export const hasCommented = async (pubkey: string): Promise<boolean> => {
  const found = await withDeadline(
    storedEvents({ kinds: [COMMENT_KIND], authors: [pubkey], limit: 1 }),
    [],
    DEADLINE_MS,
  );
  return found.length > 0;
};

/**
 * The conversation about a document as this server kept it. The relays are read
 * behind every page at once (`conversations.server`), never for one: the browser
 * reads them itself once the page is up. Null when there is nothing to serve.
 */
export const loadDiscussion = async (page: {
  pubkey: string;
  identifier: string;
  eventId: string;
}): Promise<KnownDiscussion | null> => {
  const started = Date.now();
  const coordinate = toCoordinate(page);
  const events = await withDeadline(
    storedDiscussion({ coordinate, specEventId: page.eventId }),
    [],
    DEADLINE_MS,
  );
  if (events.length === 0) return null;

  const left = Math.max(MIN_AUTHORS_MS, DEADLINE_MS - (Date.now() - started));
  const authors = await withDeadline(loadAuthors(keysOf(events)), {}, left);
  return { coordinate, events, authors };
};
