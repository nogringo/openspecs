import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import type { NostrEvent } from "@openspecs/nostr";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { npubEncode } from "nostr-tools/nip19";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "./db.server";
import {
  createLimiter,
  createRelay,
  information,
  ownRelays,
  parseFilter,
  type RelayOptions,
} from "./relay.server";
import { events } from "./schema.server";
import { queryEvents, saveEvents } from "./store.server";

const alice = generateSecretKey();
const bob = generateSecretKey();
const ALICE = getPublicKey(alice);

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

let clock = 1_000;

const sign = (
  key: Uint8Array,
  fields: { kind: number; tags?: string[][]; content?: string; created_at?: number },
): NostrEvent => {
  clock += 1;
  const { created_at = clock, tags = [], content = "", kind } = fields;
  // Without the symbol nostr-tools marks it with, so it compares equal to what JSON carries back.
  const { id, pubkey, sig } = finalizeEvent({ kind, created_at, tags, content }, key);
  return { id, pubkey, created_at, kind, tags, content, sig };
};

const docOf = (key: Uint8Array, identifier: string, created_at?: number) =>
  sign(key, { kind: 30817, tags: [["d", identifier]], content: "# Body", created_at });

/** A relay over the test database that tells its subscribers what it keeps, as the store does. */
const relayOver = (options: RelayOptions = {}) => {
  const relay = createRelay({
    database: async () => db,
    keep: async (incoming, saving) => {
      const fresh = await saveEvents(db, incoming, saving);
      relay.broadcast(fresh);
      return fresh;
    },
    ...options,
  });
  return relay;
};

const connect = (relay: ReturnType<typeof createRelay>, address = "192.0.2.1") => {
  const received: unknown[][] = [];
  const peer = relay.connect((data) => {
    received.push(JSON.parse(data));
  }, address);
  return {
    received,
    send: (...message: unknown[]) => peer.receive(JSON.stringify(message)),
    raw: (data: string) => peer.receive(data),
    close: peer.close,
    oks: () => received.filter((message) => message[0] === "OK"),
  };
};

describe("REQ", () => {
  it("answers from the database, newest first, then says EOSE", async () => {
    const older = docOf(alice, "a", 10);
    const newer = docOf(alice, "b", 20);
    await saveEvents(db, [older, newer, sign(bob, { kind: 0 })]);
    const client = connect(relayOver());

    await client.send("REQ", "docs", { kinds: [30817] });

    expect(client.received).toEqual([
      ["EVENT", "docs", newer],
      ["EVENT", "docs", older],
      ["EOSE", "docs"],
    ]);
  });

  it("sends an event matched by two filters once", async () => {
    const doc = docOf(alice, "a");
    await saveEvents(db, [doc]);
    const client = connect(relayOver());

    await client.send("REQ", "twice", { kinds: [30817] }, { authors: [ALICE] });

    expect(client.received).toEqual([
      ["EVENT", "twice", doc],
      ["EOSE", "twice"],
    ]);
  });

  it("keeps the subscription open: what is kept after EOSE is sent too", async () => {
    const relay = relayOver();
    const reader = connect(relay);
    const writer = connect(relay);
    await reader.send("REQ", "live", { kinds: [30817] });

    const doc = docOf(alice, "fresh");
    await writer.send("EVENT", doc);
    await writer.send("EVENT", sign(alice, { kind: 0 }));

    expect(reader.received).toEqual([
      ["EOSE", "live"],
      ["EVENT", "live", doc],
    ]);
  });

  it("stops at CLOSE, and a REQ under the same id replaces the subscription", async () => {
    const relay = relayOver();
    const reader = connect(relay);
    const writer = connect(relay);
    await reader.send("REQ", "sub", { kinds: [30817] });
    await reader.send("REQ", "sub", { kinds: [0] });
    await writer.send("EVENT", docOf(alice, "ignored"));
    const profile = sign(alice, { kind: 0 });
    await writer.send("EVENT", profile);
    await reader.send("CLOSE", "sub");
    await writer.send("EVENT", sign(bob, { kind: 0 }));

    expect(reader.received.filter((message) => message[0] === "EVENT")).toEqual([
      ["EVENT", "sub", profile],
    ]);
  });

  it("closes a subscription it cannot fulfil, and says why", async () => {
    const client = connect(relayOver());

    await client.send("REQ", "search", { search: "nostr" });
    await client.send("REQ", "hex", { authors: ["npub1alice"] });
    await client.send("REQ", "odd", { kinds: [1], colour: "red" });
    await client.send("REQ", "none");

    expect(client.received).toEqual([
      ["CLOSED", "search", "unsupported: search is not supported here"],
      ["CLOSED", "hex", "invalid: authors must be 64-character lowercase hex"],
      ["CLOSED", "odd", "unsupported: filter contains unknown elements"],
      ["CLOSED", "none", "invalid: a REQ carries 1 to 20 filters"],
    ]);
  });

  it("honours a limit, and zero means nothing stored but a subscription all the same", async () => {
    await saveEvents(db, [docOf(alice, "a", 10), docOf(alice, "b", 20)]);
    const relay = relayOver();
    const client = connect(relay);

    await client.send("REQ", "one", { kinds: [30817], limit: 1 });
    await client.send("REQ", "zero", { kinds: [30817], limit: 0 });
    const doc = docOf(bob, "c");
    await connect(relay).send("EVENT", doc);

    expect(client.received.map((message) => message.slice(0, 2))).toEqual([
      ["EVENT", "one"],
      ["EOSE", "one"],
      ["EOSE", "zero"],
      ["EVENT", "one"],
      ["EVENT", "zero"],
    ]);
  });

  it("says so when there is no database to read", async () => {
    const client = connect(relayOver({ database: async () => null }));

    await client.send("REQ", "sub", { kinds: [1] });

    expect(client.received).toEqual([
      ["CLOSED", "sub", "error: this relay has no database to read"],
    ]);
  });
});

describe("EVENT", () => {
  it("takes a document from anyone, keeps it, and says OK", async () => {
    const doc = docOf(bob, "new");
    const client = connect(relayOver());

    await client.send("EVENT", doc);

    expect(client.oks()).toEqual([["OK", doc.id, true, ""]]);
    expect(await queryEvents(db, { ids: [doc.id] })).toEqual([doc]);
  });

  it("says duplicate for an event it holds already", async () => {
    const doc = docOf(alice, "a");
    const client = connect(relayOver());

    await client.send("EVENT", doc);
    await client.send("EVENT", doc);

    expect(client.oks()[1]).toEqual(["OK", doc.id, true, "duplicate: already have this event"]);
  });

  it("refuses an event whose id or signature does not check", async () => {
    const doc = docOf(alice, "a");
    const otherSig = docOf(bob, "b").sig;
    const client = connect(relayOver());

    await client.send("EVENT", { ...doc, content: "# Changed" });
    await client.send("EVENT", { ...doc, sig: otherSig });

    expect(client.oks()).toEqual([
      ["OK", doc.id, false, "invalid: the id is not the hash of the event"],
      ["OK", doc.id, false, "invalid: bad signature"],
    ]);
    expect(await queryEvents(db, {})).toEqual([]);
  });

  it("refuses a gift wrap, and a comment on nothing held here", async () => {
    const wrap = sign(bob, { kind: 1059, tags: [["p", ALICE]] });
    const stray = sign(bob, { kind: 1111, tags: [["A", `30817:${ALICE}:missing`]] });
    const client = connect(relayOver());

    await client.send("EVENT", wrap);
    await client.send("EVENT", stray);

    expect(client.oks()).toEqual([
      ["OK", wrap.id, false, "restricted: this relay keeps specifications and what refers to them"],
      ["OK", stray.id, false, "restricted: this refers to nothing this relay keeps"],
    ]);
  });

  it("takes a comment on a document it holds, and a profile from a key it has never seen", async () => {
    const doc = docOf(alice, "a");
    const comment = sign(bob, { kind: 1111, tags: [["A", `30817:${ALICE}:a`]] });
    const stranger = sign(generateSecretKey(), { kind: 0, content: "{}" });
    const client = connect(relayOver());

    for (const event of [doc, comment, stranger]) await client.send("EVENT", event);

    expect(client.oks().map((message) => message[2])).toEqual([true, true, true]);
  });

  it("lets an author delete their document, then refuses it back", async () => {
    const doc = docOf(alice, "a");
    const deletion = sign(alice, { kind: 5, tags: [["a", `30817:${ALICE}:a`]] });
    const client = connect(relayOver());

    await client.send("EVENT", doc);
    await client.send("EVENT", deletion);
    await client.send("EVENT", doc);

    expect(client.oks().map((message) => message.slice(2))).toEqual([
      [true, ""],
      [true, ""],
      [false, "blocked: its author deleted it"],
    ]);
    expect(await queryEvents(db, { kinds: [30817] })).toEqual([]);
  });

  it("takes a revision older than the one held, and says a newer one is here", async () => {
    const newer = docOf(alice, "a", 20);
    const older = docOf(alice, "a", 10);
    const client = connect(relayOver());

    await client.send("EVENT", newer);
    await client.send("EVENT", older);

    expect(client.oks()[1]).toEqual([
      "OK",
      older.id,
      true,
      "duplicate: a newer version is already here",
    ]);
  });

  it("answers a malformed event with OK when it has an id, and NOTICE when not", async () => {
    const client = connect(relayOver());

    await client.send("EVENT", { id: "abc", kind: "one" });
    await client.send("EVENT", "nonsense");

    expect(client.received).toEqual([
      ["OK", "abc", false, "invalid: not a well-formed event"],
      ["NOTICE", "invalid: not a well-formed event"],
    ]);
  });

  it("says so when there is no database to keep it in", async () => {
    const doc = docOf(alice, "a");
    const client = connect(relayOver({ database: async () => null }));

    await client.send("EVENT", doc);

    expect(client.oks()).toEqual([
      ["OK", doc.id, false, "error: this relay has no database to keep it in"],
    ]);
  });
});

describe("other messages", () => {
  it("answers what it cannot read with a NOTICE", async () => {
    const client = connect(relayOver());

    await client.raw("not json");
    await client.send("COUNT", "sub", {});

    expect(client.received).toEqual([
      ["NOTICE", "invalid: a message is a JSON array that starts with its type"],
      ["NOTICE", "unsupported: COUNT"],
    ]);
  });
});

describe("parseFilter", () => {
  it("drops a kind out of range, which can match nothing", () => {
    expect(parseFilter({ kinds: [1, 70000, -1] })).toEqual({ kinds: [1] });
  });

  it("asks exact hex of #e and #p, and any string of the other tags", () => {
    expect(parseFilter({ "#e": ["note1x"] })).toBe(
      "invalid: #e must be 64-character lowercase hex",
    );
    expect(parseFilter({ "#t": ["nostr"], "#d": [""] })).toEqual({ "#t": ["nostr"], "#d": [""] });
  });
});

describe("information", () => {
  it("tells clients that writes are restricted, and how far a filter reaches", () => {
    expect(information().limitation).toMatchObject({ restricted_writes: true, max_limit: 500 });
    expect(information().supported_nips).toEqual([1, 9, 11]);
  });
});

describe("guards", () => {
  it("rate-limits writes per address, and says when to come back", async () => {
    let now = 1_000_000;
    const relay = relayOver({ now: () => now, writes: { burst: 2, perSecond: 0.5 } });
    const client = connect(relay);
    const neighbour = connect(relay, "192.0.2.1");
    const elsewhere = connect(relay, "198.51.100.7");

    await client.send("EVENT", docOf(alice, "a"));
    await neighbour.send("EVENT", docOf(alice, "b"));
    const third = docOf(alice, "c");
    await client.send("EVENT", third);
    await elsewhere.send("EVENT", docOf(bob, "d"));

    expect(client.oks()[1]).toEqual(["OK", third.id, false, "rate-limited: slow down", "2000"]);
    expect(elsewhere.oks()[0]?.[2]).toBe(true);

    now += 2000;
    await client.send("EVENT", third);
    expect(client.oks()[2]?.[2]).toBe(true);
  });

  it("rate-limits subscriptions per address", async () => {
    const relay = relayOver({ now: () => 0, reads: { burst: 1, perSecond: 4 } });
    const client = connect(relay);

    await client.send("REQ", "one", { kinds: [1] });
    await client.send("REQ", "two", { kinds: [1] });

    expect(client.received.at(-1)).toEqual(["CLOSED", "two", "rate-limited: slow down", "250"]);
  });

  it("refuses an event dated more than a quarter of an hour ahead", async () => {
    const now = 2_000_000_000_000;
    const client = connect(relayOver({ now: () => now }));
    const soon = docOf(alice, "soon", now / 1000 + 14 * 60);
    const later = docOf(alice, "later", now / 1000 + 16 * 60);

    await client.send("EVENT", soon);
    await client.send("EVENT", later);

    expect(client.oks().map((message) => message.slice(2))).toEqual([
      [true, ""],
      [false, "invalid: created_at is more than 15 minutes ahead of this relay's clock"],
    ]);
  });

  it("refuses an event with more tags than it says it takes", async () => {
    const crowded = sign(alice, {
      kind: 10000,
      tags: Array.from({ length: 2001 }, (_, index) => ["t", String(index)]),
    });
    const client = connect(relayOver());

    await client.send("EVENT", crowded);

    expect(client.oks()).toEqual([["OK", crowded.id, false, "invalid: at most 2000 tags"]]);
  });

  it("holds a hundred subscriptions on one connection, and closes the next", async () => {
    const client = connect(relayOver({ reads: { burst: 200, perSecond: 1 } }));

    for (let index = 0; index < 101; index += 1) {
      await client.send("REQ", `sub-${index}`, { kinds: [1], limit: 0 });
    }

    expect(client.received.filter((message) => message[0] === "EOSE")).toHaveLength(100);
    expect(client.received.at(-1)).toEqual([
      "CLOSED",
      "sub-100",
      "rate-limited: at most 100 subscriptions open on one connection",
    ]);
  });

  it("bounds the filters of a REQ and the values of a list", async () => {
    const client = connect(relayOver());
    const many = Array.from({ length: 21 }, () => ({ kinds: [1] }));
    const authors = Array.from({ length: 1001 }, () => "a".repeat(64));

    await client.send("REQ", "filters", ...many);
    await client.send("REQ", "values", { authors });

    expect(client.received).toEqual([
      ["CLOSED", "filters", "invalid: a REQ carries 1 to 20 filters"],
      ["CLOSED", "values", "invalid: at most 1000 values in authors"],
    ]);
  });

  it("waits for each stored event to be written before sending the next", async () => {
    await saveEvents(db, [docOf(alice, "a", 10), docOf(alice, "b", 20)]);
    const relay = relayOver();
    const written: unknown[][] = [];
    let release: () => void = () => {};
    const peer = relay.connect(
      (data) =>
        new Promise<void>((resolve) => {
          written.push(JSON.parse(data));
          release = resolve;
        }),
      "192.0.2.1",
    );

    const answering = peer.receive(JSON.stringify(["REQ", "slow", { kinds: [30817] }]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(written).toHaveLength(1);

    release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await answering;
    expect(written.map((message) => message[0])).toEqual(["EVENT", "EVENT", "EOSE"]);
  });

  it("marks what it keeps as written here, which is what the cleanup may remove", async () => {
    const saved: unknown[] = [];
    const relay = createRelay({
      database: async () => db,
      keep: async (incoming, options) => {
        saved.push(options);
        return saveEvents(db, incoming, options);
      },
    });

    await connect(relay).send("EVENT", sign(alice, { kind: 0 }));

    expect(saved).toEqual([{ writtenHere: true }]);
  });
});

describe("createLimiter", () => {
  it("lets a burst through, then one per refill", () => {
    let now = 0;
    const take = createLimiter({ burst: 2, perSecond: 1 }, () => now);

    expect([take("a"), take("a"), take("a")]).toEqual([0, 0, 1000]);
    now = 500;
    expect(take("a")).toBe(500);
    now = 1000;
    expect(take("a")).toBe(0);
    expect(take("b")).toBe(0);
  });
});

describe("information, contact", () => {
  it("names the contact key it is given, in hex", () => {
    const key = "f".repeat(64);
    expect(information({ OPENSPECS_RELAY_PUBKEY: npubEncode(key) }).pubkey).toBe(key);
  });

  it("names none when it is given none, or something that is not a key", () => {
    expect(information({})).not.toHaveProperty("pubkey");
    expect(information({ OPENSPECS_RELAY_PUBKEY: "nsec1nope" })).not.toHaveProperty("pubkey");
  });
});

describe("ownRelays", () => {
  it("is the public URL over a websocket", () => {
    expect(ownRelays("https://openspecs.uid.ovh")).toEqual(["wss://openspecs.uid.ovh/"]);
    expect(ownRelays("https://openspecs.uid.ovh/some/page")).toEqual(["wss://openspecs.uid.ovh/"]);
    expect(ownRelays("http://localhost:3000")).toEqual(["ws://localhost:3000/"]);
  });

  it("is nothing when the public URL is not set, or not a URL", () => {
    expect(ownRelays("")).toEqual([]);
    expect(ownRelays("openspecs.uid.ovh")).toEqual([]);
  });
});
