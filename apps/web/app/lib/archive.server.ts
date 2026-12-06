import {
  buildSnapshot,
  coordinateOf,
  DEFAULT_RELAYS,
  IMPORT_KEYS,
  inChunks,
  type NostrEvent,
  parseSnapshot,
  readRelay,
  relayPool,
  relaySet,
  SNAPSHOT_KIND,
  SPEC_KIND,
  type Spec,
  writeRelaysOf,
} from "@openspecs/nostr";
import type { Filter } from "nostr-tools/filter";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import { NO_ANSWER, publishTo, type RelayResult, transient } from "./publish";
import { parseSecretKey } from "./signer-key";
import { keepEvents, storedEvents } from "./store.server";

const EVERY_MS = 5 * 60 * 1000;

/** Asking only what changed never notices what a relay dropped, nor what reached it late. */
const WHOLE_READ_MS = 24 * 60 * 60 * 1000;

/** An event is dated by its author's clock, which may run behind this one. */
const CLOCK_SLACK_S = 3600;

const IDS_PER_FILTER = 100;

/**
 * How many events in a row may go unanswered before a run gives up. More than
 * one, since a relay hangs up on an event too large for it and takes the next.
 */
const MAX_UNANSWERED = 3;

const DOCUMENTS: Filter = { kinds: [SPEC_KIND] };
const SNAPSHOTS: Filter = { kinds: [SNAPSHOT_KIND], "#k": [String(SPEC_KIND)] };

export type ArchiveOptions = {
  /** Signs the snapshots. Without one, no version is archived. */
  secret?: Uint8Array | null;
  /** The relays documents and snapshots are copied to. */
  mirrors?: string[];
  sources?: string[];
  /** Null when the relay did not answer to the end. */
  read?: (relay: string, filter: Filter) => Promise<NostrEvent[] | null>;
  send?: (event: NostrEvent, relays: string[]) => Promise<RelayResult[]>;
  outbox?: (pubkey: string) => Promise<string[]>;
  stored?: (filter: Filter) => Promise<NostrEvent[]>;
  save?: (events: NostrEvent[]) => Promise<void>;
};

/** What a snapshot preserves. Its text stays in the database. */
type Kept = { version: string; coordinate: string };

/** The events a relay holds, refused or hung up on, which are the ones not to send it. */
type Holding = { ids: Set<string>; readAt: number; wholeAt: number };

/**
 * Keeps documents alive beyond the relays they were published on: each version
 * is wrapped in a kind 1349 snapshot, since relays throw away the one an edit
 * replaces, and both are copied to the mirrors. The snapshots relays hold are
 * read either way, and kept by the store on the way in.
 *
 * Only what the corpus holds is archived or copied, so a document its author
 * deleted is neither, and what was mirrored from git is left where it is.
 */
export const createArchive = (options: ArchiveOptions = {}) => {
  const secret = options.secret ?? null;
  const mirrors = relaySet(options.mirrors ?? []);
  const sources = relaySet(options.sources ?? DEFAULT_RELAYS);
  const read = options.read ?? readRelay;
  const send =
    options.send ?? ((event, relays) => publishTo(event, relays, undefined, { pool: relayPool() }));
  const outbox = options.outbox ?? ((pubkey) => writeRelaysOf([pubkey]));
  const stored = options.stored ?? storedEvents;
  const save = options.save ?? keepEvents;

  /** Null for one that proves nothing, so that it is only checked once. */
  const snapshots = new Map<string, Kept | null>();
  const holdings = new Map<string, Holding>();
  /** Versions every relay refused a snapshot of. */
  const refused = new Set<string>();
  let restored = false;
  let ranAt = Number.NEGATIVE_INFINITY;
  let running: Promise<void> | null = null;

  const file = async (events: NostrEvent[]): Promise<void> => {
    for (const event of events) {
      if (event.kind !== SNAPSHOT_KIND || snapshots.has(event.id)) continue;
      const parsed = parseSnapshot(event);
      snapshots.set(
        event.id,
        parsed?.event.kind === SPEC_KIND
          ? { version: parsed.event.id, coordinate: parsed.coordinate }
          : null,
      );
      // Hundreds of signatures in a row would hold up every page being served.
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  const catchUp = async (relay: string): Promise<void> => {
    const now = Date.now();
    const before = holdings.get(relay);
    const known = before && now - before.wholeAt < WHOLE_READ_MS ? before : null;
    const since = known ? { since: Math.floor(known.readAt / 1000) - CLOCK_SLACK_S } : {};
    const filters = mirrors.includes(relay) ? [SNAPSHOTS, DOCUMENTS] : [SNAPSHOTS];

    const found: NostrEvent[] = [];
    for (const filter of filters) {
      const events = await read(relay, { ...filter, ...since });
      if (events === null) return;
      found.push(...events);
    }
    await file(found);
    holdings.set(relay, {
      ids: new Set([...(known?.ids ?? []), ...found.map((event) => event.id)]),
      readAt: now,
      wholeAt: known?.wholeAt ?? now,
    });
  };

  const unarchived = (documents: NostrEvent[]): NostrEvent[] => {
    const versions = new Set([...snapshots.values()].map((kept) => kept?.version));
    return documents.filter((event) => !versions.has(event.id) && !refused.has(event.id));
  };

  /**
   * A snapshot is a regular event, so one published twice stays twice. The
   * sources are asked about each version first, and archiving waits when fewer
   * than half of them answer.
   */
  const preserve = async (documents: NostrEvent[], key: Uint8Array): Promise<void> => {
    const candidates = unarchived(documents);
    if (candidates.length === 0) return;
    for (const ids of inChunks(
      candidates.map((event) => event.id),
      IDS_PER_FILTER,
    )) {
      const answers = await Promise.all(
        sources.map((relay) => read(relay, { ...SNAPSHOTS, "#e": ids })),
      );
      const given = answers.filter((answer) => answer !== null);
      if (given.length * 2 < sources.length) return;
      await file(given.flat());
    }

    const targets = relaySet(sources, mirrors, await outbox(getPublicKey(key)).catch(() => []));
    let archived = 0;
    let unanswered = 0;
    for (const event of unarchived(candidates)) {
      const snapshot = finalizeEvent(
        { ...buildSnapshot(event), created_at: Math.floor(Date.now() / 1000) },
        key,
      );
      const results = await send(snapshot, targets);
      const accepted = results.filter((result) => result.accepted);
      if (accepted.length === 0) {
        if (!results.every(transient)) {
          refused.add(event.id);
          continue;
        }
        unanswered += 1;
        if (unanswered === MAX_UNANSWERED) break;
        continue;
      }
      unanswered = 0;
      for (const { relay } of accepted) holdings.get(relay)?.ids.add(snapshot.id);
      await file([snapshot]);
      await save([snapshot]);
      archived += 1;
    }
    if (archived > 0) console.info(`Archived ${archived} versions`);
  };

  const copy = async (relay: string, documents: NostrEvent[]): Promise<void> => {
    const holding = holdings.get(relay);
    if (holding === undefined) return;
    const live = new Set(documents.map(coordinateOf));
    const history = [...snapshots].flatMap(([id, kept]) =>
      kept !== null && live.has(kept.coordinate) && !holding.ids.has(id) ? [id] : [],
    );

    let copied = 0;
    let unanswered = 0;
    const deliver = async (events: NostrEvent[]): Promise<boolean> => {
      for (const event of events) {
        const [result] = await send(event, [relay]);
        if (result === undefined) return false;
        const quiet = result.message === NO_ANSWER;
        if (transient(result) && !quiet) return false;
        holding.ids.add(event.id);
        if (result.accepted) copied += 1;
        unanswered = quiet ? unanswered + 1 : 0;
        if (unanswered === MAX_UNANSWERED) return false;
      }
      return true;
    };
    let reachable = await deliver(documents.filter((event) => !holding.ids.has(event.id)));
    for (const ids of inChunks(history, IDS_PER_FILTER)) {
      if (!reachable) break;
      reachable = await deliver(await stored({ ids }));
    }
    if (copied > 0) console.info(`Copied ${copied} events to ${relay}`);
  };

  const run = async (specs: Spec[]): Promise<void> => {
    if (!restored) {
      await file(await stored(SNAPSHOTS));
      restored = true;
    }
    const documents = specs
      .filter((spec) => !IMPORT_KEYS.includes(spec.pubkey))
      .map((spec) => spec.event);
    await Promise.all(relaySet(sources, mirrors).map(catchUp));
    if (secret !== null) await preserve(documents, secret);
    await Promise.all(mirrors.map((relay) => copy(relay, documents)));
  };

  return {
    /** Called after every walk of the corpus, and runs at most every five minutes. */
    keep: (specs: Spec[]): Promise<void> => {
      if (running !== null) return running;
      if (Date.now() - ranAt < EVERY_MS) return Promise.resolve();
      ranAt = Date.now();
      running = run(specs)
        .catch((error: unknown) => console.error("Archiving stopped short:", error))
        .finally(() => {
          running = null;
        });
      return running;
    },
  };
};

/** Said rather than thrown: a key mistyped in `.env` must not take the pages down. */
export const archivistKey = (value = ""): Uint8Array | null => {
  if (value.trim() === "") return null;
  const secret = parseSecretKey(value);
  if (secret === null) {
    console.error(
      "OPENSPECS_ARCHIVIST_KEY is neither an nsec nor a key in hex, nothing is archived",
    );
  }
  return secret;
};

export const archive = createArchive({
  secret: archivistKey(process.env.OPENSPECS_ARCHIVIST_KEY),
  mirrors: (process.env.OPENSPECS_MIRRORS ?? "").split(/[\s,]+/),
});
