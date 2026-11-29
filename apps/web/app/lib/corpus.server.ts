import {
  type Cursors,
  DELETION_KIND,
  type DeletionQuery,
  fetchProfiles,
  fetchRelayLists,
  fetchSpecDeletions,
  latestByCoordinate,
  type NostrEvent,
  parseSpec,
  SPEC_KIND,
  type Spec,
  type SyncOptions,
  type SyncResult,
  syncSpecs,
  toCoordinate,
} from "@openspecs/nostr";
import { conversations } from "./conversations.server";
import { covers, type Deletion, deletionOf, storedEvents } from "./store.server";

/** As often as a page is considered fresh, so what is read from here is never older than one. */
const REFRESH_MS = 60_000;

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
};

/** Matched the way a relay matches a tag filter: the value exactly as published. */
export const hasTag = (spec: Spec, name: string, value: string): boolean =>
  spec.event.tags.some((tag) => tag[0] === name && tag[1] === value);

/**
 * Every document the read relays hold, kept by this server so that a reader is
 * never the one who waits for them. It is read whole once, then asked only what
 * changed, and a document that drops off a relay stays here, across restarts
 * too once a database keeps it. Losing a document withdraws nothing: its author
 * does that with a blank revision, or with a deletion request, which is honoured.
 */
export const createCorpus = (options: CorpusOptions = {}) => {
  const sync = options.sync ?? syncSpecs;
  const warm = options.warm ?? warmPages;
  const stored = options.stored ?? storedSpecs;
  const deletions = options.deletions ?? fetchSpecDeletions;
  const live = new Map<string, Spec>();
  const requests = new Map<string, Deletion>();
  let cursors: Cursors = {};
  let read = false;
  let deletionsSince: number | undefined;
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
   * By coordinate as well on the first ask, for the requests that carry no `k`,
   * then only what came since.
   */
  const forgetDeleted = async (): Promise<void> => {
    const asked = Math.floor(Date.now() / 1000);
    const coordinates =
      deletionsSince === undefined ? [...live.values()].map((spec) => toCoordinate(spec)) : [];
    const found = await deletions({ since: deletionsSince, coordinates }).catch(() => null);
    if (found === null) return;
    deletionsSince = asked - CLOCK_SLACK_S;
    for (const event of found) requests.set(event.id, deletionOf(event));
    for (const [key, spec] of live) if (deleted(spec)) live.delete(key);
  };

  const walk = async (): Promise<void> => {
    const result = await sync({ cursors, onPage: keep });
    keep(result.specs);
    cursors = { ...cursors, ...result.cursors };
    await forgetDeleted();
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
     * Whether its author asked for this revision to be deleted, for a revision
     * read off a relay that kept it anyway.
     */
    withdrawn: deleted,
    /**
     * Only once every relay has been read: before that a listing drawn from here
     * would pass for a short one.
     */
    specs: (): Spec[] | undefined => (read ? [...live.values()] : undefined),
  };
};

export const corpus = createCorpus();
