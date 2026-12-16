import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { NostrEvent } from "@openspecs/nostr";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { referencesOf, refusal } from "./admission.server";
import type { Db } from "./db.server";
import { events } from "./schema.server";
import { saveEvents } from "./store.server";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const CAROL = "c".repeat(64);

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
    pubkey: BOB,
    created_at: 100,
    tags: [],
    content: "",
    sig: "f".repeat(128),
    ...fields,
  };
};

const held = async (): Promise<NostrEvent> => {
  const doc = eventOf({ kind: 30817, pubkey: ALICE, tags: [["d", "nip-01"]] });
  await saveEvents(db, [doc]);
  return doc;
};

describe("refusal", () => {
  it("takes a specification from anyone", async () => {
    expect(await refusal(db, eventOf({ kind: 30817, tags: [["d", "new"]] }))).toBeNull();
  });

  it("takes who somebody is from any key, known here or not", async () => {
    for (const kind of [0, 10002, 10000, 10063]) {
      expect(await refusal(db, eventOf({ kind }))).toBeNull();
    }
  });

  it("refuses a kind that has nothing to do with specifications, a gift wrap among them", async () => {
    await held();
    for (const kind of [1, 4, 1059, 20001, 30023]) {
      expect(await refusal(db, eventOf({ kind, tags: [["a", `30817:${ALICE}:nip-01`]] }))).toMatch(
        /^restricted: /,
      );
    }
  });

  it("takes what refers to a document held, by address or by revision", async () => {
    const doc = await held();
    const byAddress = eventOf({ kind: 1111, tags: [["A", `30817:${ALICE}:nip-01`]] });
    const byRevision = eventOf({ kind: 7, tags: [["e", doc.id]] });
    const quoted = eventOf({ kind: 1111, tags: [["q", `30817:${ALICE}:nip-01`]] });

    for (const event of [byAddress, byRevision, quoted]) {
      expect(await refusal(db, event)).toBeNull();
    }
  });

  it("takes a reply to a comment held, which names the comment alone", async () => {
    const doc = await held();
    const comment = eventOf({ kind: 1111, tags: [["E", doc.id]] });
    await saveEvents(db, [comment]);

    expect(await refusal(db, eventOf({ kind: 7, tags: [["e", comment.id]] }))).toBeNull();
  });

  it("refuses what refers to nothing held here", async () => {
    await held();
    const elsewhere = eventOf({ kind: 1111, tags: [["A", `30817:${CAROL}:other`]] });
    const nowhere = eventOf({ kind: 9735 });

    expect(await refusal(db, elsewhere)).toMatch(/^restricted: /);
    expect(await refusal(db, nowhere)).toMatch(/^restricted: /);
  });

  it("takes a deletion request from a key that has anything here, which is all it can reach", async () => {
    await held();
    const aimless = { kind: 5, tags: [["e", "d".repeat(64)]] };

    expect(await refusal(db, eventOf({ ...aimless, pubkey: ALICE }))).toBeNull();
    expect(await refusal(db, eventOf({ ...aimless, pubkey: CAROL }))).toMatch(/^restricted: /);
  });

  it("takes a report about an account held here, named in its p alone", async () => {
    await held();

    expect(await refusal(db, eventOf({ kind: 1984, tags: [["p", ALICE, "spam"]] }))).toBeNull();
    expect(await refusal(db, eventOf({ kind: 1984, tags: [["p", CAROL, "spam"]] }))).toMatch(
      /^restricted: /,
    );
  });
});

describe("referencesOf", () => {
  it("reads ids and addresses off the tags that carry them, and a q as either", () => {
    const id = "d".repeat(64);
    const event = eventOf({
      kind: 1111,
      tags: [
        ["E", id],
        ["e", "not hex"],
        ["a", `30817:${ALICE}:x`],
        ["q", id],
        ["q", `30817:${ALICE}:y`],
        ["p", ALICE],
        ["e"],
      ],
    });

    expect(referencesOf(event)).toEqual({
      ids: [id],
      coordinates: [`30817:${ALICE}:x`, `30817:${ALICE}:y`],
    });
  });
});
