import { compareMarkdown } from "@openspecs/markdown";
import {
  coordinateOf,
  DELETION_KIND,
  type NostrEvent,
  parsePubkey,
  parseSnapshot,
  parseSpec,
  SNAPSHOT_KIND,
  type Spec,
  tagValue,
} from "@openspecs/nostr";
import { createLoadCache, withDeadline } from "./cache.server";
import { REFRESH_MS } from "./corpus.server";
import { loadSpec } from "./specs.server";
import { covers, deletionOf, storedEvents, storedRevisions } from "./store.server";

/** A document page is not held up for a link to its older versions. */
const DEADLINE_MS = 1000;

/** Signatures checked and texts compared in a row would hold up every page being served. */
const breathe = () => new Promise((resolve) => setImmediate(resolve));

/** Newest first, the lowest id on a tie, as NIP-01 ranks them. */
const byAge = (a: NostrEvent, b: NostrEvent): number =>
  b.created_at - a.created_at || (a.id < b.id ? -1 : 1);

/**
 * The versions this one replaced, newest first: the revisions read off the
 * relays, and those only a kind 1349 snapshot preserves. What was observed, then,
 * never proof of everything its author published.
 *
 * A snapshot is signed by whoever archived it, so its author's deletion request
 * never takes it off a relay: the request is applied to what it carries instead.
 * A document overwritten with a placeholder was withdrawn, and has no history.
 */
export const earlierVersions = async (current: NostrEvent): Promise<Spec[]> => {
  const coordinate = coordinateOf(current);
  if (coordinate === null || (parseSpec(current)?.isStub ?? true)) return [];

  const [revisions, snapshots, requests] = await Promise.all([
    storedRevisions(current),
    storedEvents({ kinds: [SNAPSHOT_KIND], "#a": [coordinate] }),
    storedEvents({ kinds: [DELETION_KIND], authors: [current.pubkey] }),
  ]);

  const found = new Map([current, ...revisions].map((event) => [event.id, event]));
  for (const snapshot of snapshots) {
    if (found.has(tagValue(snapshot, "e"))) continue;
    const kept = parseSnapshot(snapshot);
    if (kept?.coordinate === coordinate) found.set(kept.event.id, kept.event);
    await breathe();
  }

  const deletions = requests.map(deletionOf);
  return [...found.values()]
    .filter(
      (event) =>
        event.id !== current.id &&
        byAge(current, event) < 0 &&
        !deletions.some((deletion) => covers(deletion, event)),
    )
    .sort(byAge)
    .map(parseSpec)
    .filter((spec): spec is Spec => spec !== null && !spec.isStub);
};

const counts = createLoadCache<number>({
  max: 2000,
  ttlMs: REFRESH_MS,
  staleMs: 60 * 60 * 1000,
});

export const countEarlierVersions = (current: NostrEvent): Promise<number> =>
  withDeadline(
    counts.get(current.id, async () => (await earlierVersions(current)).length),
    0,
    DEADLINE_MS,
  ).catch(() => 0);

/** Every version of the document at this address, the current one first, or null when there is none. */
export const loadVersions = async (author: string, identifier: string): Promise<Spec[] | null> => {
  const pubkey = parsePubkey(author);
  const cached = pubkey === null ? null : await loadSpec(pubkey, identifier);
  const current = cached === null ? null : parseSpec(cached.event);
  return current === null ? null : [current, ...(await earlierVersions(current.event))];
};

const passages = createLoadCache<number>({ max: 5000, ttlMs: Number.POSITIVE_INFINITY });

/** How many passages each version changed in the one before it. Null for the oldest. */
export const countChanges = async (versions: Spec[]): Promise<(number | null)[]> => {
  const changed: (number | null)[] = [];
  for (const [at, version] of versions.entries()) {
    const before = versions[at + 1];
    changed.push(
      before === undefined
        ? null
        : await passages.get(`${before.event.id}:${version.event.id}`, async () => {
            await breathe();
            return compareMarkdown(before.content, version.content).changes.length;
          }),
    );
  }
  return changed;
};
