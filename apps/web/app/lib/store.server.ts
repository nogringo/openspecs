import { coordinateOf, DELETION_KIND, type NostrEvent, onRelayEvents } from "@openspecs/nostr";
import {
  and,
  arrayOverlaps,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Filter } from "nostr-tools/filter";
import { type Db, database, reportDatabase } from "./db.server";
import { events } from "./schema.server";

const isReplaceable = (kind: number) => kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000);
const isEphemeral = (kind: number) => kind >= 20000 && kind < 30000;
const isAddressable = (kind: number) => kind >= 30000 && kind < 40000;

/** NIP-01 files an addressable event under its `d`, and one carrying none under an empty one. */
const addressOf = (event: NostrEvent): string | null => {
  if (isReplaceable(event.kind)) return "";
  if (!isAddressable(event.kind)) return null;
  return event.tags.find((tag) => tag[0] === "d")?.[1] ?? "";
};

/** NIP-01 only matches single-letter tags, and only on the first value of each. */
const tagKeys = (event: NostrEvent): string[] => [
  ...new Set(
    event.tags
      .filter((tag) => /^[a-zA-Z]$/.test(tag[0] ?? "") && typeof tag[1] === "string")
      .map((tag) => `${tag[0]}:${tag[1]}`),
  ),
];

/**
 * Postgres refuses a NUL anywhere in text or JSON, and a single refused row
 * fails the batch it came in with, so such an event is left to the relays.
 */
export const storable = (event: NostrEvent): boolean =>
  Number.isInteger(event.kind) &&
  event.kind >= 0 &&
  event.kind <= 65535 &&
  !isEphemeral(event.kind) &&
  Number.isSafeInteger(event.created_at) &&
  event.created_at >= 0 &&
  !JSON.stringify(event).includes("\\u0000");

const rowOf = (event: NostrEvent, writtenHere: boolean) => ({
  id: event.id,
  pubkey: event.pubkey,
  kind: event.kind,
  createdAt: event.created_at,
  d: addressOf(event),
  tags: tagKeys(event),
  event: {
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.created_at,
    kind: event.kind,
    tags: event.tags,
    content: event.content,
    sig: event.sig,
  },
  writtenHere,
});

export type Deletion = {
  pubkey: string;
  createdAt: number;
  ids: Set<string>;
  coordinates: Set<string>;
};

/**
 * NIP-09 only reaches events signed by the key that signed the request, so an
 * `a` naming somebody else's address is dropped here rather than matched later.
 */
export const deletionOf = (event: NostrEvent): Deletion => {
  const values = (name: string) =>
    event.tags.flatMap((tag) => (tag[0] === name && tag[1] ? [tag[1]] : []));
  return {
    pubkey: event.pubkey,
    createdAt: event.created_at,
    ids: new Set(values("e")),
    coordinates: new Set(
      values("a").filter((coordinate) => {
        const [kind, pubkey] = coordinate.split(":");
        return /^\d+$/.test(kind ?? "") && pubkey === event.pubkey;
      }),
    ),
  };
};

/**
 * A request is never deleted itself: NIP-09 gives one aimed at another no
 * effect. An `a` reaches every revision up to the request's own second, that
 * second included: the text says "up to" without saying which, and the blank
 * revision a withdrawal publishes can share its second with the request.
 */
export const covers = (deletion: Deletion, event: NostrEvent): boolean => {
  if (event.kind === DELETION_KIND || event.pubkey !== deletion.pubkey) return false;
  if (deletion.ids.has(event.id)) return true;
  const coordinate = coordinateOf(event);
  return (
    coordinate !== null &&
    deletion.coordinates.has(coordinate) &&
    event.created_at <= deletion.createdAt
  );
};

const forget = async (db: Db, deletion: Deletion): Promise<void> => {
  const named: (SQL | undefined)[] = [...deletion.coordinates].map((coordinate) => {
    const [kind, , ...rest] = coordinate.split(":");
    return and(
      eq(events.kind, Number(kind)),
      eq(events.d, rest.join(":")),
      lte(events.createdAt, deletion.createdAt),
    );
  });
  if (deletion.ids.size > 0) named.push(inArray(events.id, [...deletion.ids]));
  if (named.length === 0) return;
  await db
    .delete(events)
    .where(and(eq(events.pubkey, deletion.pubkey), ne(events.kind, DELETION_KIND), or(...named)));
};

/**
 * NIP-01 keeps only the newest of a replaceable event, the lowest id on a tie.
 * Addressable events keep every revision: those are what a history is read from.
 */
const keepNewest = async (db: Db, saved: NostrEvent[]): Promise<void> => {
  const replaced = saved.filter((event) => isReplaceable(event.kind));
  if (replaced.length === 0) return;
  const ranked = db
    .select({
      id: events.id,
      rank: sql<number>`row_number() over (partition by ${events.pubkey}, ${events.kind} order by ${events.createdAt} desc, ${events.id} asc)`.as(
        "rank",
      ),
    })
    .from(events)
    .where(
      and(
        inArray(events.pubkey, [...new Set(replaced.map((event) => event.pubkey))]),
        inArray(events.kind, [...new Set(replaced.map((event) => event.kind))]),
      ),
    )
    .as("ranked");
  await db
    .delete(events)
    .where(inArray(events.id, db.select({ id: ranked.id }).from(ranked).where(gt(ranked.rank, 1))));
};

const CHUNK = 500;

/** The deletion requests held or arriving that name any of these events, by id or by address. */
const deletionsNaming = async (db: Db, batch: NostrEvent[]): Promise<Deletion[]> => {
  const named = batch.flatMap((event) => {
    const coordinate = coordinateOf(event);
    return coordinate === null ? [`e:${event.id}`] : [`e:${event.id}`, `a:${coordinate}`];
  });
  const held = await db
    .select({ event: events.event })
    .from(events)
    .where(and(eq(events.kind, DELETION_KIND), arrayOverlaps(events.tags, named)));
  const arriving = batch.filter((event) => event.kind === DELETION_KIND).map(deletionOf);
  return [...held.map((row) => deletionOf(row.event)), ...arriving];
};

/** Whether a deletion request kept here already reaches this event. */
export const isDeleted = async (db: Db, event: NostrEvent): Promise<boolean> =>
  (await deletionsNaming(db, [event])).some((deletion) => covers(deletion, event));

/** No newer revision at the same address, which a regular event never has. */
const newestAtItsAddress = (db: Db): SQL | undefined => {
  const newer = alias(events, "newer");
  return or(
    isNull(events.d),
    notExists(
      db
        .select({ id: newer.id })
        .from(newer)
        .where(
          and(
            eq(newer.pubkey, events.pubkey),
            eq(newer.kind, events.kind),
            eq(newer.d, events.d),
            or(
              gt(newer.createdAt, events.createdAt),
              and(eq(newer.createdAt, events.createdAt), lt(newer.id, events.id)),
            ),
          ),
        ),
    ),
  );
};

/**
 * Whatever a stored deletion request already covers is not kept, and a request
 * that arrives takes what it covers with it, as NIP-09 asks a relay to.
 *
 * Returns what this save added and still holds as the newest at its address:
 * what a relay hands its subscribers. An older revision that arrives late is
 * kept for the history all the same, but nobody is told about it.
 */
export type SaveOptions = {
  /** Sent to this server's own relay, rather than read off another one. */
  writtenHere?: boolean;
};

export const saveEvents = async (
  db: Db,
  incoming: NostrEvent[],
  options: SaveOptions = {},
): Promise<NostrEvent[]> => {
  const batch = [...new Map(incoming.filter(storable).map((event) => [event.id, event])).values()];
  if (batch.length === 0) return [];

  return db.transaction(async (tx) => {
    const arriving = batch.filter((event) => event.kind === DELETION_KIND).map(deletionOf);
    const deletions = await deletionsNaming(tx, batch);
    const kept = batch.filter((event) => !deletions.some((deletion) => covers(deletion, event)));

    const inserted: string[] = [];
    for (let at = 0; at < kept.length; at += CHUNK) {
      const rows = await tx
        .insert(events)
        .values(
          kept.slice(at, at + CHUNK).map((event) => rowOf(event, options.writtenHere ?? false)),
        )
        .onConflictDoNothing()
        .returning({ id: events.id });
      inserted.push(...rows.map((row) => row.id));
    }
    for (const deletion of arriving) await forget(tx, deletion);
    await keepNewest(tx, kept);

    const fresh: NostrEvent[] = [];
    for (let at = 0; at < inserted.length; at += CHUNK) {
      const rows = await tx
        .select({ event: events.event })
        .from(events)
        .where(and(inArray(events.id, inserted.slice(at, at + CHUNK)), newestAtItsAddress(tx)));
      fresh.push(...rows.map((row) => row.event));
    }
    return fresh;
  });
};

/**
 * NIP-01 filter semantics, so anything that asks the relays can ask this the
 * same way. Like a relay, it answers with the newest revision of an address,
 * unless the revision is asked for by its id.
 */
export const queryEvents = async (db: Db, filter: Filter): Promise<NostrEvent[]> => {
  // Search is not something a column answers, and answering everything instead would be worse.
  if (filter.limit === 0 || filter.search !== undefined) return [];

  const where: (SQL | undefined)[] = [];
  if (filter.ids !== undefined) {
    if (filter.ids.length === 0) return [];
    where.push(inArray(events.id, filter.ids));
  }
  if (filter.authors !== undefined) {
    if (filter.authors.length === 0) return [];
    where.push(inArray(events.pubkey, filter.authors));
  }
  if (filter.kinds !== undefined) {
    if (filter.kinds.length === 0) return [];
    where.push(inArray(events.kind, filter.kinds));
  }
  for (const [key, values] of Object.entries(filter)) {
    if (!/^#[a-zA-Z]$/.test(key) || !Array.isArray(values)) continue;
    if (values.length === 0) return [];
    where.push(
      arrayOverlaps(
        events.tags,
        values.map((value) => `${key[1]}:${value}`),
      ),
    );
  }
  if (filter.since !== undefined) where.push(gte(events.createdAt, filter.since));
  if (filter.until !== undefined) where.push(lte(events.createdAt, filter.until));
  if (filter.ids === undefined) where.push(newestAtItsAddress(db));

  const query = db
    .select({ event: events.event })
    .from(events)
    .where(and(...where))
    .orderBy(desc(events.createdAt), asc(events.id))
    .$dynamic();
  const rows = await (filter.limit === undefined ? query : query.limit(filter.limit));
  return rows.map((row) => row.event);
};

/** Every revision kept at the address of this event, which a filter only answers the newest of. */
export const queryRevisions = async (db: Db, event: NostrEvent): Promise<NostrEvent[]> => {
  const d = addressOf(event);
  if (d === null) return [];
  const rows = await db
    .select({ event: events.event })
    .from(events)
    .where(and(eq(events.pubkey, event.pubkey), eq(events.kind, event.kind), eq(events.d, d)))
    .orderBy(desc(events.createdAt), asc(events.id));
  return rows.map((row) => row.event);
};

/**
 * Whether any of these ids, or any revision at any of these addresses, is held.
 * An address that does not parse names nothing.
 */
export const holdsAny = async (db: Db, ids: string[], coordinates: string[]): Promise<boolean> => {
  const named: (SQL | undefined)[] = [];
  if (ids.length > 0) named.push(inArray(events.id, ids));
  for (const coordinate of coordinates) {
    const [kind, pubkey, ...rest] = coordinate.split(":");
    if (!/^\d{1,5}$/.test(kind ?? "") || pubkey === undefined || rest.length === 0) continue;
    named.push(
      and(eq(events.kind, Number(kind)), eq(events.pubkey, pubkey), eq(events.d, rest.join(":"))),
    );
  }
  if (named.length === 0) return false;
  const found = await db
    .select({ id: events.id })
    .from(events)
    .where(or(...named))
    .limit(1);
  return found.length > 0;
};

/** Whether anything signed by one of these keys is held. */
export const holdsAnyBy = async (db: Db, pubkeys: string[]): Promise<boolean> => {
  if (pubkeys.length === 0) return false;
  const found = await db
    .select({ id: events.id })
    .from(events)
    .where(inArray(events.pubkey, pubkeys))
    .limit(1);
  return found.length > 0;
};

/**
 * Removes the events of these kinds that were sent to this server's own relay
 * before `before`, from keys that have nothing else here. What a read brought
 * stays, whoever signed it. Returns how many went.
 */
export const forgetStrangers = async (db: Db, kinds: number[], before: Date): Promise<number> => {
  const other = alias(events, "other");
  const gone = await db
    .delete(events)
    .where(
      and(
        eq(events.writtenHere, true),
        inArray(events.kind, kinds),
        lt(events.receivedAt, before),
        notExists(
          db
            .select({ id: other.id })
            .from(other)
            .where(and(eq(other.pubkey, events.pubkey), notInArray(other.kind, kinds))),
        ),
      ),
    )
    .returning({ id: events.id });
  return gone.length;
};

type KeptListener = (fresh: NostrEvent[]) => void;

const listeners = new Set<KeptListener>();

/** Told of every event a save adds as the newest at its address, whoever brought it. */
export const onKept = (listener: KeptListener): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const tell = (fresh: NostrEvent[]): void => {
  if (fresh.length === 0) return;
  for (const listener of listeners) {
    try {
      listener(fresh);
    } catch (error) {
      console.error("A listener failed on kept events:", error);
    }
  }
};

let queue: Promise<unknown> = Promise.resolve();

/**
 * One batch at a time, in the order the relays answered: two saves racing over
 * the same profile could each keep the revision the other was about to prune.
 *
 * What the save added, or null when there was no database to keep it in. The
 * listeners hear of it before the caller does, so whoever is told an event was
 * kept can count on the corpus holding it already.
 */
export const keepEvents = (
  incoming: NostrEvent[],
  options: SaveOptions = {},
): Promise<NostrEvent[] | null> => {
  const saved = queue.then(async () => {
    const db = await database();
    if (db === null) return null;
    try {
      const fresh = await saveEvents(db, incoming, options);
      reportDatabase(null);
      return fresh;
    } catch (error) {
      reportDatabase(error);
      return null;
    }
  });
  queue = saved;
  return saved.then((fresh) => {
    if (fresh !== null) tell(fresh);
    return fresh;
  });
};

/** What this server kept, or nothing at all when it has no database to ask. */
const asked = async (query: (db: Db) => Promise<NostrEvent[]>): Promise<NostrEvent[]> => {
  const db = await database();
  if (db === null) return [];
  try {
    const found = await query(db);
    reportDatabase(null);
    return found;
  } catch (error) {
    reportDatabase(error);
    return [];
  }
};

export const storedEvents = (filter: Filter): Promise<NostrEvent[]> =>
  asked((db) => queryEvents(db, filter));

export const storedRevisions = (event: NostrEvent): Promise<NostrEvent[]> =>
  asked((db) => queryRevisions(db, event));

onRelayEvents((incoming) => void keepEvents(incoming));
