import {
  type Cursors,
  DEFAULT_RELAYS,
  DELETION_KIND,
  type DeletionQuery,
  fetchProfiles,
  fetchRelayLists,
  fetchSpecDeletions,
  IMPORT_RELAYS,
  latestByCoordinate,
  type NostrEvent,
  parseSpec,
  type RelayList,
  relaySet,
  SPEC_KIND,
  type Spec,
  type SyncOptions,
  type SyncResult,
  syncSpecs,
  toCoordinate,
} from "@openspecs/nostr";
import { archive } from "./archive.server";
import { conversations } from "./conversations.server";
import { covers, type Deletion, deletionOf, onKept, storedEvents } from "./store.server";

/** How far behind the relays a page can be, since pages are drawn from here alone. */
export const REFRESH_MS = 60_000;

/** Only the first walk after a restart with nothing kept is ever waited on, and never for long. */
export const FIRST_WALK_MS = 5000;

/**
 * Asking only what came since never finds a document dated before what a relay
 * already served, which is every one the importer dates by its commit. The relays
 * in `IMPORT_RELAYS` are this project's own, so they can be read whole more often.
 */
export const WHOLE_READ_MS = 24 * 60 * 60 * 1000;
export const IMPORT_READ_MS = 60 * 60 * 1000;

/** A request is dated by its author's clock, which may run behind this one. */
const CLOCK_SLACK_S = 3600;

export type CorpusOptions = {
  sync?: (options: SyncOptions) => Promise<SyncResult>;
  /** What a page about these documents will ask for, asked before anyone opens one. */
  warm?: (specs: Spec[]) => void;
  refreshMs?: number;
  /**
   * What the database kept from earlier walks, documents and the deletion
   * requests aimed at them, so a restart does not begin from nothing.
   */
  stored?: () => Promise<NostrEvent[]>;
  /** The deletion requests aimed at documents, which no walk asking for documents brings. */
  deletions?: (query: DeletionQuery) => Promise<NostrEvent[]>;
  /** Where the authors held publish, which the read relays may not mirror. */
  relayLists?: (pubkeys: string[]) => Promise<Map<string, RelayList>>;
};

const storedSpecs = async (): Promise<NostrEvent[]> =>
  (
    await Promise.all([
      storedEvents({ kinds: [SPEC_KIND] }),
      storedEvents({ kinds: [DELETION_KIND], "#k": [String(SPEC_KIND)] }),
    ])
  ).flat();

const warmPages = (specs: Spec[]): void => {
  const authors = [...new Set(specs.map((spec) => spec.pubkey))];
  void fetchProfiles(authors);
  void fetchRelayLists(authors);
  void conversations.sweep(specs);
  void archive.keep(specs);
};

/** Matched the way a relay matches a tag filter: the value exactly as published. */
export const hasTag = (spec: Spec, name: string, value: string): boolean =>
  spec.event.tags.some((tag) => tag[0] === name && tag[1] === value);

/**
 * Every document the read relays hold, and the write relays of the authors found
 * there, kept by this server so that a page is drawn from here and never from a
 * relay. Each relay is read whole now and then, and asked only what changed in
 * between, and a document that drops off a relay stays here, across restarts
 * too once a database keeps it. Losing a document withdraws nothing: its author
 * does that with a blank revision, or with a deletion request, which is honoured.
 */
export const createCorpus = (options: CorpusOptions = {}) => {
  const sync = options.sync ?? syncSpecs;
  const warm = options.warm ?? warmPages;
  const stored = options.stored ?? storedSpecs;
  const deletions = options.deletions ?? fetchSpecDeletions;
  const relayLists = options.relayLists ?? fetchRelayLists;
  const live = new Map<string, Spec>();
  const requests = new Map<string, Deletion>();
  /** Per relay, where its next ask for deletion requests starts. */
  const deletionsSince = new Map<string, number>();
  /** Per relay, when it was last read whole. */
  const wholeAt = new Map<string, number>();
  const imported = relaySet(IMPORT_RELAYS);
  let cursors: Cursors = {};
  let read = false;
  let first: Promise<void> | null = null;
  let walking: Promise<void> | null = null;

  const keyOf = (pubkey: string, identifier: string) => `${pubkey}:${identifier}`;

  const deleted = (spec: Spec): boolean =>
    [...requests.values()].some((request) => covers(request, spec.event));

  const keep = (specs: Spec[]): void => {
    for (const spec of specs) {
      if (deleted(spec)) continue;
      const key = keyOf(spec.pubkey, spec.identifier);
      const current = live.get(key);
      const [newest] = latestByCoordinate(current === undefined ? [spec] : [current, spec]);
      if (newest !== undefined) live.set(key, newest);
    }
  };

  /**
   * By coordinate as well the first time a relay is asked, for the requests that
   * carry no `k`, then only what came since. Relays asked at the same time share
   * one query.
   */
  const forgetDeleted = async (relays: string[]): Promise<void> => {
    const asked = Math.floor(Date.now() / 1000);
    const bySince = new Map<number | undefined, string[]>();
    for (const relay of relays) {
      const since = deletionsSince.get(relay);
      bySince.set(since, [...(bySince.get(since) ?? []), relay]);
    }
    await Promise.all(
      [...bySince].map(async ([since, group]) => {
        const coordinates = since === undefined ? [...live.values()].map(toCoordinate) : [];
        const found = await deletions({ relays: group, since, coordinates }).catch(() => null);
        if (found === null) return;
        for (const relay of group) deletionsSince.set(relay, asked - CLOCK_SLACK_S);
        for (const event of found) requests.set(event.id, deletionOf(event));
      }),
    );
    for (const [key, spec] of live) if (deleted(spec)) live.delete(key);
  };

  const absorb = (result: SyncResult): void => {
    keep(result.specs);
    cursors = { ...cursors, ...result.cursors };
  };

  /** Where to resume each relay, less the ones due to be read whole again. */
  const resume = (relays: string[]): Cursors => {
    const now = Date.now();
    const due = relays.filter((relay) => {
      const every = imported.includes(relay) ? IMPORT_READ_MS : WHOLE_READ_MS;
      return now - (wholeAt.get(relay) ?? Number.NEGATIVE_INFINITY) >= every;
    });
    for (const relay of due) wholeAt.set(relay, now);
    return Object.fromEntries(Object.entries(cursors).filter(([relay]) => !due.includes(relay)));
  };

  /** The write relays of the authors held, beyond the read relays already walked. */
  const outboxes = async (): Promise<string[]> => {
    const authors = [...new Set([...live.values()].map((spec) => spec.pubkey))];
    const lists = await relayLists(authors).catch(() => new Map<string, RelayList>());
    const walked = new Set(relaySet(DEFAULT_RELAYS));
    return relaySet([...lists.values()].flatMap((list) => list.write)).filter(
      (relay) => !walked.has(relay),
    );
  };

  const walk = async (): Promise<void> => {
    absorb(await sync({ cursors: resume(relaySet(DEFAULT_RELAYS)), onPage: keep }));
    const elsewhere = await outboxes();
    if (elsewhere.length > 0) {
      absorb(await sync({ relays: elsewhere, cursors: resume(elsewhere), onPage: keep }));
    }
    await forgetDeleted(relaySet(DEFAULT_RELAYS, elsewhere));
    read = true;
    warm([...live.values()]);
  };

  /** A corpus the database kept is a whole one, so listings may be drawn from it at once. */
  const restore = async (): Promise<boolean> => {
    const held = await stored().catch(() => []);
    for (const event of held) {
      if (event.kind === DELETION_KIND) requests.set(event.id, deletionOf(event));
    }
    const specs = held.map(parseSpec).filter((spec): spec is Spec => spec !== null);
    keep(specs);
    if (specs.length === 0) return false;
    read = true;
    return true;
  };

  const tick = (): Promise<void> => {
    walking ??= walk()
      .catch(() => {})
      .finally(() => {
        walking = null;
      });
    return walking;
  };

  return {
    /**
     * Idempotent, and settles with what the database kept or with the first
     * walk, whichever is there first: a later walk runs on a timer, behind
     * whoever is reading.
     */
    start: (): Promise<void> => {
      if (first !== null) return first;
      setInterval(() => void tick(), options.refreshMs ?? REFRESH_MS).unref();
      first = new Promise<void>((settle) => {
        void restore().then((restored) => {
          if (restored) settle();
        });
        void tick().then(settle);
      });
      return first;
    },
    /** As soon as a page of the first walk holds it, which is long before the walk ends. */
    spec: (pubkey: string, identifier: string): Spec | undefined =>
      live.get(keyOf(pubkey, identifier)),
    /**
     * Only once every relay has been read: before that a listing drawn from here
     * would pass for a short one.
     */
    specs: (): Spec[] | undefined => (read ? [...live.values()] : undefined),
    /**
     * What the database just kept, whoever brought it, so a document sent to this
     * server's own relay is on its page at once rather than after the next walk.
     */
    take: (events: NostrEvent[]): void => {
      for (const event of events) {
        if (event.kind !== DELETION_KIND) continue;
        const request = deletionOf(event);
        const aimsAtSpecs =
          [...request.coordinates].some((coordinate) => coordinate.startsWith(`${SPEC_KIND}:`)) ||
          [...live.values()].some((spec) => covers(request, spec.event));
        if (aimsAtSpecs) requests.set(event.id, request);
      }
      for (const [key, spec] of live) if (deleted(spec)) live.delete(key);
      keep(
        events
          .filter((event) => event.kind === SPEC_KIND)
          .map(parseSpec)
          .filter((spec): spec is Spec => spec !== null),
      );
    },
  };
};

export const corpus = createCorpus();

onKept((events) => corpus.take(events));
