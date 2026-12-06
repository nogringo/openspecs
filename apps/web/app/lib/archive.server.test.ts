import {
  buildSnapshot,
  IMPORT_KEYS,
  type NostrEvent,
  parseSnapshot,
  parseSpec,
  SNAPSHOT_KIND,
  SPEC_KIND,
  type Spec,
} from "@openspecs/nostr";
import { type Filter, matchFilter } from "nostr-tools/filter";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ArchiveOptions, archivistKey, createArchive } from "./archive.server";
import type { RelayResult } from "./publish";

const author = generateSecretKey();
const archivist = generateSecretKey();
const ONE = "wss://one.example/";
const TWO = "wss://two.example/";
const MIRROR = "wss://mirror.example/";

const specOf = (identifier: string, content = "Body.", createdAt = 1): Spec => {
  const spec = parseSpec(
    finalizeEvent(
      { kind: SPEC_KIND, content, tags: [["d", identifier]], created_at: createdAt },
      author,
    ),
  );
  if (spec === null) throw new Error("the fixture does not parse as a document");
  return spec;
};

const snapshotOf = (spec: Spec, tags = buildSnapshot(spec.event).tags): NostrEvent =>
  finalizeEvent({ ...buildSnapshot(spec.event), tags, created_at: 2 }, generateSecretKey());

let held: Map<string, NostrEvent[]>;
let down: Set<string>;
let refusals: Map<string, string>;
let database: NostrEvent[];

const on = (relay: string): NostrEvent[] => held.get(relay) ?? [];
const snapshotsOn = (relay: string): NostrEvent[] =>
  on(relay).filter((event) => event.kind === SNAPSHOT_KIND);

const send = vi.fn(
  async (event: NostrEvent, relays: string[]): Promise<RelayResult[]> =>
    relays.map((relay) => {
      if (down.has(relay)) return { relay, accepted: false, message: "not reached" };
      const refusal = refusals.get(relay);
      if (refusal !== undefined) return { relay, accepted: false, message: refusal };
      held.set(relay, [...on(relay), event]);
      return { relay, accepted: true, message: "accepted" };
    }),
);

const read = vi.fn(async (relay: string, filter: Filter) =>
  down.has(relay) ? null : on(relay).filter((event) => matchFilter(filter, event)),
);

const archiveWith = (options: ArchiveOptions = {}) =>
  createArchive({
    sources: [ONE, TWO],
    read,
    send,
    outbox: async () => [],
    stored: async (filter) => database.filter((event) => matchFilter(filter, event)),
    save: async (events) => {
      database.push(...events);
    },
    ...options,
  });

const later = () => vi.setSystemTime(Date.now() + 5 * 60 * 1000);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "info").mockImplementation(() => {});
  held = new Map();
  down = new Set();
  refusals = new Map();
  database = [];
  send.mockClear();
  read.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("archiving versions", () => {
  it("wraps each version once, where readers look and where the archivist writes", async () => {
    const own = "wss://archivist.example/";
    const archive = archiveWith({ secret: archivist, outbox: async () => [own] });
    const first = specOf("a", "First.", 1);
    const second = specOf("a", "Second.", 2);

    await archive.keep([first]);
    later();
    await archive.keep([first]);
    later();
    await archive.keep([second]);

    for (const relay of [ONE, TWO, own]) {
      expect(snapshotsOn(relay).map((event) => parseSnapshot(event)?.event.id)).toEqual([
        first.event.id,
        second.event.id,
      ]);
    }
    expect(snapshotsOn(ONE).every((event) => event.pubkey === getPublicKey(archivist))).toBe(true);
    expect(database).toHaveLength(2);
  });

  it("signs nothing without a key", async () => {
    await archiveWith().keep([specOf("a")]);
    expect(send).not.toHaveBeenCalled();
  });

  it("leaves a version alone when somebody preserved it, on a relay or in the database", async () => {
    const [a, b] = [specOf("a"), specOf("b")];
    held.set(TWO, [snapshotOf(a)]);
    database = [snapshotOf(b)];
    await archiveWith({ secret: archivist }).keep([a, b]);
    expect(send).not.toHaveBeenCalled();
  });

  it("is not talked out of archiving by a snapshot of something else", async () => {
    const [target, other] = [specOf("target"), specOf("other")];
    held.set(ONE, [snapshotOf(other, buildSnapshot(target.event).tags)]);
    await archiveWith({ secret: archivist }).keep([target]);
    expect(snapshotsOn(TWO)).toHaveLength(1);
  });

  it("waits when fewer than half of the sources answer", async () => {
    down = new Set([ONE, TWO]);
    const archive = archiveWith({ secret: archivist, mirrors: [MIRROR] });
    await archive.keep([specOf("a")]);
    expect(snapshotsOn(MIRROR)).toHaveLength(0);

    down = new Set([ONE]);
    later();
    await archive.keep([specOf("a")]);
    expect(snapshotsOn(TWO)).toHaveLength(1);
  });

  it("goes on past a version no relay answered about", async () => {
    const [large, small] = [specOf("large"), specOf("small")];
    send.mockImplementationOnce(async (_, relays) =>
      relays.map((relay) => ({ relay, accepted: false, message: "no answer" })),
    );
    await archiveWith({ secret: archivist }).keep([large, small]);
    expect(snapshotsOn(ONE).map((event) => parseSnapshot(event)?.event.id)).toEqual([
      small.event.id,
    ]);
  });

  it("does not sign again what every relay refused", async () => {
    refusals = new Map([ONE, TWO].map((relay) => [relay, "invalid: too large"]));
    const archive = archiveWith({ secret: archivist });
    await archive.keep([specOf("a")]);
    later();
    await archive.keep([specOf("a")]);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("copying to mirrors", () => {
  it("sends what the mirror lacks, history included, and nothing twice", async () => {
    const [there, missing] = [specOf("there"), specOf("missing")];
    const history = snapshotOf(specOf("missing", "Older.", 0));
    held.set(MIRROR, [there.event]);
    database = [history];
    const archive = archiveWith({ mirrors: [MIRROR] });

    await archive.keep([there, missing]);
    later();
    await archive.keep([there, missing]);

    expect(send.mock.calls.map(([event, relays]) => [event.id, relays])).toEqual([
      [missing.event.id, [MIRROR]],
      [history.id, [MIRROR]],
    ]);
  });

  it("never copies or archives what was mirrored from git", async () => {
    const imported = { ...specOf("01"), pubkey: IMPORT_KEYS[0] ?? "" };
    await archiveWith({ secret: archivist, mirrors: [MIRROR] }).keep([imported]);
    expect(send).not.toHaveBeenCalled();
  });

  it("does not spread the history of a document the corpus no longer holds", async () => {
    database = [snapshotOf(specOf("deleted"))];
    await archiveWith({ mirrors: [MIRROR] }).keep([specOf("live")]);
    expect(snapshotsOn(MIRROR)).toHaveLength(0);
  });

  it("sends nothing to a mirror that did not answer, and tries again later", async () => {
    down = new Set([MIRROR]);
    const archive = archiveWith({ mirrors: [MIRROR] });
    await archive.keep([specOf("a")]);
    expect(send).not.toHaveBeenCalled();

    down = new Set();
    later();
    await archive.keep([specOf("a")]);
    expect(on(MIRROR)).toHaveLength(1);
  });

  it("takes no for an answer until the next whole read, but not a pause", async () => {
    refusals = new Map([[MIRROR, "rate-limited: slow down"]]);
    const archive = archiveWith({ mirrors: [MIRROR] });
    const spec = specOf("a");
    await archive.keep([spec]);

    refusals = new Map([[MIRROR, "blocked: not here"]]);
    later();
    await archive.keep([spec]);
    later();
    await archive.keep([spec]);
    expect(send).toHaveBeenCalledTimes(2);

    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
    await archive.keep([spec]);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("goes on past an event the mirror hangs up on", async () => {
    const [large, small] = [specOf("large"), specOf("small")];
    send.mockImplementationOnce(async (_, relays) =>
      relays.map((relay) => ({ relay, accepted: false, message: "no answer" })),
    );
    await archiveWith({ mirrors: [MIRROR] }).keep([large, small]);
    expect(on(MIRROR).map((event) => event.id)).toEqual([small.event.id]);
  });

  it("stops at the third event in a row a mirror leaves unanswered", async () => {
    refusals = new Map([[MIRROR, "no answer"]]);
    await archiveWith({ mirrors: [MIRROR] }).keep(["a", "b", "c", "d"].map((d) => specOf(d)));
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("keep", () => {
  it("runs at most every five minutes, and then asks only what changed", async () => {
    const archive = archiveWith();
    await archive.keep([]);
    await archive.keep([]);
    expect(read).toHaveBeenCalledTimes(2);

    later();
    await archive.keep([]);
    expect(read.mock.calls.map(([, filter]) => filter.since !== undefined)).toEqual([
      false,
      false,
      true,
      true,
    ]);
  });
});

describe("archivistKey", () => {
  it("is null for no key, and says so for one it cannot read", () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(archivistKey("a".repeat(64))).toHaveLength(32);
    expect(archivistKey("")).toBeNull();
    expect(said).not.toHaveBeenCalled();
    expect(archivistKey("hunter2")).toBeNull();
    expect(said).toHaveBeenCalledOnce();
  });
});
