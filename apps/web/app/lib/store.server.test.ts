import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { NostrEvent } from "@openspecs/nostr";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "./db.server";
import { events } from "./schema.server";
import {
  forgetStrangers,
  holdsAny,
  holdsAnyBy,
  isDeleted,
  queryEvents,
  queryRevisions,
  saveEvents,
} from "./store.server";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);

let db: Db;

beforeAll(async () => {
  const pglite = drizzle({ client: new PGlite() });
  await migrate(pglite, {
    migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)),
  });
  db = pglite;
});

beforeEach(async () => {
  await db.delete(events);
});

let ids = 0;

const eventOf = (fields: Partial<NostrEvent> & { kind: number }): NostrEvent => {
  ids += 1;
  return {
    id: ids.toString(16).padStart(64, "0"),
    pubkey: ALICE,
    created_at: 100,
    tags: [],
    content: "",
    sig: "f".repeat(128),
    ...fields,
  };
};

const idsOf = (found: NostrEvent[]) => found.map((event) => event.id);

describe("queryEvents", () => {
  it("answers a filter as a relay would, newest first", async () => {
    const old = eventOf({ kind: 1, created_at: 1, tags: [["t", "nostr"]] });
    const fresh = eventOf({ kind: 1, created_at: 3, tags: [["t", "nostr"]] });
    const other = eventOf({ kind: 1, created_at: 2, tags: [["t", "git"]] });
    const theirs = eventOf({ kind: 1, created_at: 4, pubkey: BOB, tags: [["t", "nostr"]] });
    await saveEvents(db, [old, fresh, other, theirs]);

    expect(idsOf(await queryEvents(db, { kinds: [1], authors: [ALICE], "#t": ["nostr"] }))).toEqual(
      [fresh.id, old.id],
    );
    expect(idsOf(await queryEvents(db, { kinds: [1], limit: 2 }))).toEqual([theirs.id, fresh.id]);
  });

  it("reads since and until as inclusive", async () => {
    const [one, two, three] = [1, 2, 3].map((created_at) => eventOf({ kind: 1, created_at }));
    await saveEvents(
      db,
      [one, two, three].filter((event) => event !== undefined),
    );

    expect(idsOf(await queryEvents(db, { since: 2, until: 2 }))).toEqual([two?.id]);
  });

  it("puts the lowest id first when two events share a second", async () => {
    const high = eventOf({ kind: 1, id: "9".repeat(64) });
    const low = eventOf({ kind: 1, id: "1".repeat(64) });
    await saveEvents(db, [high, low]);

    expect(idsOf(await queryEvents(db, { kinds: [1] }))).toEqual([low.id, high.id]);
  });

  it("matches nothing on an empty list, rather than reading it as absent", async () => {
    await saveEvents(db, [eventOf({ kind: 1, tags: [["e", "x"]] })]);

    for (const filter of [
      { ids: [] },
      { authors: [] },
      { kinds: [] },
      { "#e": [] },
      { limit: 0 },
    ]) {
      expect(await queryEvents(db, filter)).toEqual([]);
    }
  });

  it("matches a tag on its first value only", async () => {
    await saveEvents(db, [eventOf({ kind: 1, tags: [["e", "first", "second"]] })]);

    expect(await queryEvents(db, { "#e": ["first"] })).toHaveLength(1);
    expect(await queryEvents(db, { "#e": ["second"] })).toEqual([]);
  });

  it("answers no search, which a column cannot", async () => {
    await saveEvents(db, [eventOf({ kind: 1, content: "hello" })]);

    expect(await queryEvents(db, { search: "hello" })).toEqual([]);
  });
});

describe("saveEvents", () => {
  it("keeps the event exactly as the relay served it", async () => {
    const event = eventOf({ kind: 1, tags: [["t", "nostr"]], content: "hello" });
    await saveEvents(db, [{ ...event, extra: true } as NostrEvent]);

    expect(await queryEvents(db, { ids: [event.id] })).toEqual([event]);
  });

  it("keeps only the newest of a replaceable event, the lowest id on a tie", async () => {
    const old = eventOf({ kind: 0, created_at: 1 });
    const high = eventOf({ kind: 0, created_at: 2, id: "9".repeat(64) });
    await saveEvents(db, [old, high]);
    const low = eventOf({ kind: 0, created_at: 2, id: "1".repeat(64) });
    await saveEvents(db, [low]);

    expect(idsOf(await queryEvents(db, { ids: [old.id, high.id, low.id] }))).toEqual([low.id]);
  });

  it("keeps every revision of an addressable event and answers with the newest", async () => {
    const first = eventOf({ kind: 30817, created_at: 1, tags: [["d", "doc"]] });
    const second = eventOf({ kind: 30817, created_at: 2, tags: [["d", "doc"]] });
    const sibling = eventOf({ kind: 30817, created_at: 1, tags: [["d", "other"]] });
    await saveEvents(db, [first, second, sibling]);

    expect(idsOf(await queryEvents(db, { kinds: [30817] }))).toEqual([second.id, sibling.id]);
    expect(idsOf(await queryEvents(db, { ids: [first.id] }))).toEqual([first.id]);
    expect(idsOf(await queryRevisions(db, second))).toEqual([second.id, first.id]);
  });

  it("leaves out what Postgres would refuse, and what is never kept", async () => {
    const nul = eventOf({ kind: 1, content: "a\u0000b" });
    const ephemeral = eventOf({ kind: 20001 });
    const fine = eventOf({ kind: 1 });
    await saveEvents(db, [nul, ephemeral, fine]);

    expect(idsOf(await queryEvents(db, {}))).toEqual([fine.id]);
  });
});

describe("deletion requests", () => {
  it("take what they name with them, from the same key only", async () => {
    const mine = eventOf({ kind: 1 });
    const theirs = eventOf({ kind: 1, pubkey: BOB });
    await saveEvents(db, [mine, theirs]);
    const deletion = eventOf({
      kind: 5,
      created_at: 200,
      tags: [
        ["e", mine.id],
        ["e", theirs.id],
      ],
    });
    await saveEvents(db, [deletion]);

    expect(idsOf(await queryEvents(db, { kinds: [1] }))).toEqual([theirs.id]);
    expect(idsOf(await queryEvents(db, { kinds: [5] }))).toEqual([deletion.id]);
  });

  it("reach an address up to their own second, that second included", async () => {
    const before = eventOf({ kind: 30817, created_at: 9, tags: [["d", "doc"]] });
    const blank = eventOf({ kind: 30817, created_at: 10, tags: [["d", "doc"]] });
    await saveEvents(db, [before, blank]);
    await saveEvents(db, [
      eventOf({ kind: 5, created_at: 10, tags: [["a", `30817:${ALICE}:doc`]] }),
    ]);
    const after = eventOf({ kind: 30817, created_at: 11, tags: [["d", "doc"]] });
    await saveEvents(db, [after]);

    expect(idsOf(await queryEvents(db, { kinds: [30817] }))).toEqual([after.id]);
    expect(await queryEvents(db, { ids: [before.id, blank.id] })).toEqual([]);
  });

  it("ignore an address that belongs to another key", async () => {
    const theirs = eventOf({ kind: 30817, pubkey: BOB, tags: [["d", "doc"]] });
    await saveEvents(db, [theirs]);
    await saveEvents(db, [
      eventOf({ kind: 5, created_at: 200, tags: [["a", `30817:${BOB}:doc`]] }),
    ]);

    expect(idsOf(await queryEvents(db, { kinds: [30817] }))).toEqual([theirs.id]);
  });

  it("keep out an event that arrives after the request naming it", async () => {
    const late = eventOf({ kind: 1 });
    await saveEvents(db, [eventOf({ kind: 5, created_at: 200, tags: [["e", late.id]] })]);
    await saveEvents(db, [late]);

    expect(await queryEvents(db, { kinds: [1] })).toEqual([]);
  });

  it("have no effect on another deletion request", async () => {
    const first = eventOf({ kind: 5, created_at: 200, tags: [["e", "c".repeat(64)]] });
    await saveEvents(db, [first]);
    await saveEvents(db, [eventOf({ kind: 5, created_at: 201, tags: [["e", first.id]] })]);

    expect(await queryEvents(db, { kinds: [5] })).toHaveLength(2);
  });
});

describe("what a save reports", () => {
  it("names the events it added, and none it already held", async () => {
    const first = eventOf({ kind: 1 });
    expect(idsOf(await saveEvents(db, [first]))).toEqual([first.id]);

    const second = eventOf({ kind: 1 });
    expect(idsOf(await saveEvents(db, [first, second]))).toEqual([second.id]);
  });

  it("leaves out a revision older than the one held, kept for the history or not", async () => {
    await saveEvents(db, [eventOf({ kind: 30817, created_at: 2, tags: [["d", "doc"]] })]);
    const older = eventOf({ kind: 30817, created_at: 1, tags: [["d", "doc"]] });
    expect(await saveEvents(db, [older])).toEqual([]);
    expect(idsOf(await queryEvents(db, { ids: [older.id] }))).toEqual([older.id]);

    await saveEvents(db, [eventOf({ kind: 0, created_at: 2 })]);
    expect(await saveEvents(db, [eventOf({ kind: 0, created_at: 1 })])).toEqual([]);
  });

  it("leaves out what a deletion request in the same batch takes, and names the request", async () => {
    const note = eventOf({ kind: 1 });
    const deletion = eventOf({ kind: 5, created_at: 200, tags: [["e", note.id]] });

    expect(idsOf(await saveEvents(db, [note, deletion]))).toEqual([deletion.id]);
  });
});

describe("holdsAny", () => {
  it("finds an event by its id, and an address by any revision kept there", async () => {
    const note = eventOf({ kind: 1 });
    const first = eventOf({ kind: 30817, created_at: 1, tags: [["d", "a:b"]] });
    await saveEvents(db, [note, first]);
    await saveEvents(db, [eventOf({ kind: 30817, created_at: 2, tags: [["d", "a:b"]] })]);

    expect(await holdsAny(db, [note.id], [])).toBe(true);
    expect(await holdsAny(db, [], [`30817:${ALICE}:a:b`])).toBe(true);
    expect(await holdsAny(db, ["c".repeat(64)], [`30817:${BOB}:a:b`])).toBe(false);
  });

  it("reads an address that does not parse as naming nothing", async () => {
    await saveEvents(db, [eventOf({ kind: 30817, tags: [["d", ""]] })]);

    expect(await holdsAny(db, [], ["30817", `nope:${ALICE}:`, `9999999:${ALICE}:`])).toBe(false);
  });
});

describe("holdsAnyBy", () => {
  it("finds a key by anything it signed", async () => {
    await saveEvents(db, [eventOf({ kind: 0 })]);

    expect(await holdsAnyBy(db, [ALICE])).toBe(true);
    expect(await holdsAnyBy(db, [BOB])).toBe(false);
    expect(await holdsAnyBy(db, [])).toBe(false);
  });
});

describe("isDeleted", () => {
  it("sees a request held for the event, by id or by address", async () => {
    const note = eventOf({ kind: 1 });
    const doc = eventOf({ kind: 30817, created_at: 5, tags: [["d", "doc"]] });
    await saveEvents(db, [
      eventOf({ kind: 5, created_at: 10, tags: [["e", note.id]] }),
      eventOf({ kind: 5, created_at: 10, tags: [["a", `30817:${ALICE}:doc`]] }),
    ]);

    expect(await isDeleted(db, note)).toBe(true);
    expect(await isDeleted(db, doc)).toBe(true);
    expect(await isDeleted(db, { ...doc, id: "d".repeat(64), created_at: 11 })).toBe(false);
    // NIP-09 only reaches the signer's own events, whatever the id says.
    expect(await isDeleted(db, { ...note, pubkey: BOB })).toBe(false);
  });
});

describe("forgetStrangers", () => {
  const IDENTITY = [0, 10002, 10000, 10063];
  const LATER = new Date(Date.now() + 60_000);

  it("removes who somebody is, sent here by a key that wrote nothing else", async () => {
    await saveEvents(db, [eventOf({ kind: 0 }), eventOf({ kind: 10002 })], { writtenHere: true });

    expect(await forgetStrangers(db, IDENTITY, LATER)).toBe(2);
    expect(await queryEvents(db, {})).toEqual([]);
  });

  it("keeps it for a key that wrote anything else, wherever that came from", async () => {
    await saveEvents(db, [eventOf({ kind: 0 })], { writtenHere: true });
    await saveEvents(db, [eventOf({ kind: 7, tags: [["e", "c".repeat(64)]] })]);

    expect(await forgetStrangers(db, IDENTITY, LATER)).toBe(0);
  });

  it("keeps what a read brought, and what came too recently", async () => {
    await saveEvents(db, [eventOf({ kind: 0 })]);
    await saveEvents(db, [eventOf({ kind: 0, pubkey: BOB })], { writtenHere: true });

    expect(await forgetStrangers(db, IDENTITY, new Date(Date.now() - 60_000))).toBe(0);
    expect(await forgetStrangers(db, IDENTITY, LATER)).toBe(1);
    expect((await queryEvents(db, {})).map((event) => event.pubkey)).toEqual([ALICE]);
  });

  it("does not mark as written here an event a read had already brought", async () => {
    const profile = eventOf({ kind: 0 });
    await saveEvents(db, [profile]);
    await saveEvents(db, [profile], { writtenHere: true });

    expect(await forgetStrangers(db, IDENTITY, LATER)).toBe(0);
  });
});
