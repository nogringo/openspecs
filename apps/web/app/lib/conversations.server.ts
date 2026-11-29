import {
  COMMENT_KIND,
  CONVERSATION_RELAYS,
  discussionFilters,
  fetchProfiles,
  fetchRelayLists,
  inChunks,
  MAX_REFERENCE_PASSES,
  type NostrEvent,
  parseComment,
  queryRelays,
  REACTION_KIND,
  type RelayList,
  referenceFilters,
  relaySet,
  type Spec,
  toCoordinate,
} from "@openspecs/nostr";
import type { Filter } from "nostr-tools/filter";
import { mentionedKeys } from "./mention";

/** A comment is dated by its author's clock, which may run behind this one. */
const CLOCK_SLACK_S = 3600;

/**
 * Asking only what changed misses what reaches a relay late under an old date: a
 * comment rebroadcast from elsewhere, or one sent while the relay was down.
 */
const WHOLE_READ_MS = 24 * 60 * 60 * 1000;

export type ConversationsOptions = {
  ask?: (relays: string[], filter: Filter) => Promise<NostrEvent[]>;
  relayLists?: (pubkeys: string[]) => Promise<Map<string, RelayList>>;
  /** Read for the names a page draws next to each comment, and kept by the store. */
  profiles?: (pubkeys: string[]) => Promise<unknown>;
};

type Thread = { coordinate: string; specEventId: string; pubkey: string };

/** What one set of relays was asked last time, and when. */
type Asked = { at: number; coordinates: Set<string> };

const threadOf = (spec: Spec): Thread => ({
  coordinate: toCoordinate(spec),
  specEventId: spec.event.id,
  pubkey: spec.pubkey,
});

/**
 * Every conversation about the corpus, read by this server on its own schedule
 * so that no page has to. What the relays answer is kept by the store on the way
 * in, which is where a page reads it from.
 *
 * The same filters and the same reference passes `fetchDiscussionEvents` puts
 * one document through, for every document at once: first on the relays every
 * conversation is sent to, then on each author's own, about their documents only.
 */
export const createConversations = (options: ConversationsOptions = {}) => {
  const ask = options.ask ?? queryRelays;
  const relayLists = options.relayLists ?? fetchRelayLists;
  const profiles = options.profiles ?? fetchProfiles;
  /** Per comment or reaction, the documents whose conversation it is part of. */
  const owners = new Map<string, Set<string>>();
  const asked = new Map<string, Asked>();
  /** Who wrote or was named in a comment this sweep found. */
  let people = new Set<string>();
  let wholeAt = 0;
  let sweeping: Promise<void> | null = null;

  const idsOf = (coordinates: Set<string>): string[] =>
    [...owners].flatMap(([id, of]) =>
      [...of].some((coordinate) => coordinates.has(coordinate)) ? [id] : [],
    );

  /**
   * Files each comment and reaction under the documents it hangs from, and
   * returns the ids a reference pass asks about, which `gatherDiscussion` picks
   * the same way: comments, the parents they name, and reactions.
   */
  const file = (events: NostrEvent[], threads: Thread[]): string[] => {
    const coordinates = new Set(threads.map((thread) => thread.coordinate));
    const revisions = new Map(threads.map((thread) => [thread.specEventId, thread.coordinate]));
    const ids = new Set<string>();

    for (const event of events) {
      if (event.kind !== COMMENT_KIND && event.kind !== REACTION_KIND) continue;
      const of = new Set<string>();
      for (const [name, value = ""] of event.tags) {
        if ((name === "A" || name === "a") && coordinates.has(value)) of.add(value);
        if (name !== "E" && name !== "e") continue;
        const revision = revisions.get(value);
        if (revision !== undefined) of.add(revision);
        for (const coordinate of owners.get(value) ?? []) {
          if (coordinates.has(coordinate)) of.add(coordinate);
        }
      }
      if (of.size === 0) continue;
      if (event.kind === COMMENT_KIND) {
        for (const key of [event.pubkey, ...mentionedKeys(event.content)]) people.add(key);
      }

      const parent = event.kind === COMMENT_KIND ? parseComment(event)?.parentId : null;
      for (const id of parent ? [event.id, parent] : [event.id]) {
        const known = owners.get(id) ?? new Set<string>();
        for (const coordinate of of) known.add(coordinate);
        owners.set(id, known);
        ids.add(id);
      }
    }
    return [...ids];
  };

  const read = async (
    relays: string[],
    threads: Thread[],
    since: number | undefined,
  ): Promise<void> => {
    const query = async (filters: Filter[]): Promise<NostrEvent[]> =>
      (
        await Promise.all(
          filters.map((filter) => ask(relays, since === undefined ? filter : { ...filter, since })),
        )
      ).flat();

    const coordinates = new Set(threads.map((thread) => thread.coordinate));
    const sent = new Set(idsOf(coordinates));
    let found = await query([
      ...discussionFilters(
        [...coordinates],
        threads.map((thread) => thread.specEventId),
      ),
      ...referenceFilters([...sent]),
    ]);
    for (let pass = 0; ; pass += 1) {
      const next = file(found, threads).filter((id) => !sent.has(id));
      if (next.length === 0 || pass === MAX_REFERENCE_PASSES) return;
      for (const id of next) sent.add(id);
      found = await query(referenceFilters(next));
    }
  };

  /**
   * A document these relays were asked about before is asked what changed since,
   * and one they were not is read whole.
   */
  const sweepRelays = async (relays: string[], threads: Thread[], at: number): Promise<void> => {
    if (threads.length === 0) return;
    const key = relays.join(" ");
    const before = asked.get(key);
    const known = threads.filter((thread) => before?.coordinates.has(thread.coordinate));
    const fresh = threads.filter((thread) => !before?.coordinates.has(thread.coordinate));
    await Promise.all([
      known.length > 0 && before !== undefined
        ? read(relays, known, before.at - CLOCK_SLACK_S)
        : null,
      fresh.length > 0 ? read(relays, fresh, undefined) : null,
    ]);
    asked.set(key, { at, coordinates: new Set(threads.map((thread) => thread.coordinate)) });
  };

  /**
   * The relays every conversation is sent to go first, so that what they hold
   * is already known when an author's own relays are asked for replies to it.
   */
  const run = async (specs: Spec[]): Promise<void> => {
    const at = Math.floor(Date.now() / 1000);
    people = new Set();
    if (Date.now() - wholeAt >= WHOLE_READ_MS) {
      asked.clear();
      wholeAt = Date.now();
    }
    const threads = specs.map(threadOf);
    const lists = relayLists([...new Set(threads.map((thread) => thread.pubkey))]).catch(
      () => new Map<string, RelayList>(),
    );

    await sweepRelays(CONVERSATION_RELAYS, threads, at);

    const elsewhere = new Map<string, Thread[]>();
    const known = await lists;
    for (const thread of threads) {
      const list = known.get(thread.pubkey);
      for (const relay of relaySet(list?.read ?? [], list?.write ?? [])) {
        if (CONVERSATION_RELAYS.includes(relay)) continue;
        elsewhere.set(relay, [...(elsewhere.get(relay) ?? []), thread]);
      }
    }
    await Promise.all([...elsewhere].map(([relay, ofRelay]) => sweepRelays([relay], ofRelay, at)));
    for (const chunk of inChunks([...people])) await profiles(chunk).catch(() => {});
  };

  return {
    /** One at a time: a sweep still running when the next walk ends is left to finish. */
    sweep: (specs: Spec[]): Promise<void> => {
      sweeping ??= run(specs)
        .catch(() => {})
        .finally(() => {
          sweeping = null;
        });
      return sweeping;
    },
  };
};

export const conversations = createConversations();
