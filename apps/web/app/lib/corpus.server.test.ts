import {
  DEFAULT_RELAYS,
  IMPORT_RELAYS,
  type NostrEvent,
  parseSpec,
  type RelayList,
  relaySet,
  SPEC_KIND,
  type Spec,
  type SyncOptions,
  type SyncResult,
} from "@openspecs/nostr";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCorpus, hasTag, IMPORT_READ_MS, WHOLE_READ_MS } from "./corpus.server";

const ALICE = "1336a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";
const BOB = "2446a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";
const OUTBOX = relaySet(["wss://alice.example"])[0] ?? "";
const IMPORTS = relaySet(IMPORT_RELAYS)[0] ?? "";
const READ = relaySet(DEFAULT_RELAYS).find((relay) => relay !== IMPORTS) ?? "";

let ids = 0;

const specOf = (pubkey: string, identifier: string, createdAt: number, content = "Body."): Spec => {
  ids += 1;
  const spec = parseSpec({
    id: ids.toString(16).padStart(64, "0"),
    pubkey,
    created_at: createdAt,
    kind: SPEC_KIND,
    tags: [
      ["d", identifier],
      ["t", "nostr"],
    ],
    content,
    sig: "b".repeat(128),
  });
  if (spec === null) throw new Error("the fixture does not parse as a document");
  return spec;
};

const resultOf = (specs: Spec[]): SyncResult => ({
  specs,
  cursors: { "wss://relay.example": { newestAt: 1, exhausted: true } },
});

/** No database, no deletion requests and no relay lists, unless a test hands some over. */
const offline = {
  stored: async () => [],
  deletions: async () => [],
  relayLists: async () => new Map<string, RelayList>(),
};

const deletionOf = (pubkey: string, identifier: string, createdAt: number): NostrEvent => {
  ids += 1;
  return {
    id: ids.toString(16).padStart(64, "0"),
    pubkey,
    created_at: createdAt,
    kind: 5,
    tags: [
      ["a", `${SPEC_KIND}:${pubkey}:${identifier}`],
      ["k", String(SPEC_KIND)],
    ],
    content: "",
    sig: "b".repeat(128),
  };
};

afterEach(() => {
  vi.useRealTimers();
});

describe("createCorpus", () => {
  it("holds a document as soon as a page brings it, and the whole listing only at the end", async () => {
    let release: () => void = () => {};
    const sync = vi.fn(
      (options: SyncOptions) =>
        new Promise<SyncResult>((resolve) => {
          options.onPage?.([specOf(ALICE, "nip-01", 1)]);
          release = () => resolve(resultOf([specOf(ALICE, "nip-01", 1)]));
        }),
    );
    const corpus = createCorpus({ ...offline, sync, warm: () => {} });

    const walked = corpus.start();
    expect(corpus.spec(ALICE, "nip-01")?.identifier).toBe("nip-01");
    expect(corpus.specs()).toBeUndefined();

    release();
    await walked;
    expect(corpus.specs()?.map((spec) => spec.identifier)).toEqual(["nip-01"]);
  });

  it("keeps the newest revision of a document, a blank one included", async () => {
    const sync = vi.fn(async () =>
      resultOf([specOf(ALICE, "nip-01", 2, ""), specOf(ALICE, "nip-01", 1)]),
    );
    const corpus = createCorpus({ ...offline, sync, warm: () => {} });

    await corpus.start();
    expect(corpus.spec(ALICE, "nip-01")?.isEmpty).toBe(true);
  });

  it("keeps what a later walk no longer brings", async () => {
    vi.useFakeTimers();
    const sync = vi
      .fn<(options: SyncOptions) => Promise<SyncResult>>()
      .mockResolvedValueOnce(resultOf([specOf(ALICE, "nip-01", 1)]))
      .mockResolvedValue(resultOf([specOf(BOB, "nip-02", 2)]));
    const corpus = createCorpus({ ...offline, sync, warm: () => {}, refreshMs: 1000 });

    await corpus.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(
      corpus
        .specs()
        ?.map((spec) => spec.identifier)
        .sort(),
    ).toEqual(["nip-01", "nip-02"]);
  });

  it("asks only what changed, and never walks twice at once", async () => {
    vi.useFakeTimers();
    let release: () => void = () => {};
    const sync = vi
      .fn<(options: SyncOptions) => Promise<SyncResult>>()
      .mockResolvedValueOnce(resultOf([specOf(ALICE, "nip-01", 1)]))
      .mockImplementation(
        () =>
          new Promise<SyncResult>((resolve) => {
            release = () => resolve(resultOf([]));
          }),
      );
    const corpus = createCorpus({ ...offline, sync, warm: () => {}, refreshMs: 1000 });

    await corpus.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync.mock.calls[1]?.[0].cursors).toEqual({
      "wss://relay.example": { newestAt: 1, exhausted: true },
    });

    release();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sync).toHaveBeenCalledTimes(3);
  });

  it("reads a relay whole again every day, and the importer's every hour", async () => {
    vi.useFakeTimers();
    const sync = vi.fn(async (_: SyncOptions) => ({
      specs: [],
      cursors: {
        [READ]: { newestAt: 5, exhausted: true },
        [IMPORTS]: { newestAt: 5, exhausted: true },
      },
    }));
    const corpus = createCorpus({
      ...offline,
      sync,
      warm: () => {},
      refreshMs: IMPORT_READ_MS / 2,
    });
    const resumed = () => Object.keys(sync.mock.lastCall?.[0].cursors ?? {}).sort();

    await corpus.start();
    expect(resumed()).toEqual([]);

    await vi.advanceTimersByTimeAsync(IMPORT_READ_MS / 2);
    expect(resumed()).toEqual([READ, IMPORTS].sort());

    await vi.advanceTimersByTimeAsync(IMPORT_READ_MS / 2);
    expect(resumed()).toEqual([READ]);

    await vi.advanceTimersByTimeAsync(WHOLE_READ_MS - IMPORT_READ_MS);
    expect(resumed()).toEqual([]);
  });

  it("warms every document it holds after each walk", async () => {
    const warm = vi.fn();
    const sync = vi.fn(async () =>
      resultOf([specOf(ALICE, "nip-01", 1), specOf(ALICE, "nip-02", 1), specOf(BOB, "x", 1)]),
    );
    const corpus = createCorpus({ ...offline, sync, warm });

    await corpus.start();
    const warmed: Spec[] = warm.mock.calls[0]?.[0] ?? [];
    expect(warmed.map((spec) => spec.identifier).sort()).toEqual(["nip-01", "nip-02", "x"]);
  });

  it("settles with the first walk, not with one running later", async () => {
    vi.useFakeTimers();
    const sync = vi
      .fn<(options: SyncOptions) => Promise<SyncResult>>()
      .mockResolvedValueOnce(resultOf([]))
      .mockImplementation(() => new Promise<SyncResult>(() => {}));
    const corpus = createCorpus({ ...offline, sync, warm: () => {}, refreshMs: 1000 });

    await corpus.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sync).toHaveBeenCalledTimes(2);
    await expect(corpus.start()).resolves.toBeUndefined();
  });

  it("starts once, however often it is asked to", async () => {
    const sync = vi.fn(async () => resultOf([]));
    const corpus = createCorpus({ ...offline, sync, warm: () => {} });

    await Promise.all([corpus.start(), corpus.start()]);
    await corpus.start();
    expect(sync).toHaveBeenCalledTimes(1);
  });
});

describe("createCorpus, on the authors' own relays", () => {
  it("walks the write relays of the authors it holds, beyond the read relays", async () => {
    const sync = vi.fn(async (options: SyncOptions) =>
      options.relays === undefined
        ? resultOf([specOf(ALICE, "nip-01", 1)])
        : resultOf([specOf(ALICE, "only-mine", 2)]),
    );
    const relayLists = vi.fn(async () => new Map([[ALICE, { write: [OUTBOX, READ], read: [] }]]));
    const corpus = createCorpus({ ...offline, sync, relayLists, warm: () => {} });

    await corpus.start();
    expect(relayLists).toHaveBeenCalledWith([ALICE]);
    expect(sync.mock.calls[1]?.[0].relays).toEqual([OUTBOX]);
    expect(
      corpus
        .specs()
        ?.map((spec) => spec.identifier)
        .sort(),
    ).toEqual(["nip-01", "only-mine"]);
  });

  it("walks no further when the authors publish where it already reads", async () => {
    const sync = vi.fn(async () => resultOf([specOf(ALICE, "nip-01", 1)]));
    const relayLists = async () => new Map([[ALICE, { write: [READ], read: [] }]]);
    const corpus = createCorpus({ ...offline, sync, relayLists, warm: () => {} });

    await corpus.start();
    expect(sync).toHaveBeenCalledTimes(1);
  });
});

describe("createCorpus, with a database", () => {
  it("starts from what the database kept, before any relay answers", async () => {
    const sync = vi.fn(() => new Promise<SyncResult>(() => {}));
    const corpus = createCorpus({
      ...offline,
      sync,
      warm: () => {},
      stored: async () => [specOf(ALICE, "nip-01", 1).event],
    });

    await corpus.start();
    expect(corpus.specs()?.map((spec) => spec.identifier)).toEqual(["nip-01"]);
  });

  it("waits for the walk when the database kept nothing", async () => {
    let release: () => void = () => {};
    const sync = vi.fn(
      () =>
        new Promise<SyncResult>((resolve) => {
          release = () => resolve(resultOf([specOf(ALICE, "nip-01", 1)]));
        }),
    );
    const corpus = createCorpus({ ...offline, sync, warm: () => {} });

    const started = corpus.start();
    await Promise.resolve();
    expect(corpus.specs()).toBeUndefined();
    release();
    await started;
    expect(corpus.specs()).toHaveLength(1);
  });

  it("keeps the newer revision, whichever of the two arrives first", async () => {
    const corpus = createCorpus({
      ...offline,
      sync: async () => resultOf([specOf(ALICE, "nip-01", 2, "Walked.")]),
      warm: () => {},
      stored: async () => [specOf(ALICE, "nip-01", 1, "Stored.").event],
    });

    await corpus.start();
    await vi.waitFor(() => expect(corpus.spec(ALICE, "nip-01")?.event.content).toBe("Walked."));
  });
});

describe("createCorpus, with deletion requests", () => {
  it("drops a document its author asked to delete, and keeps it out", async () => {
    vi.useFakeTimers();
    const sync = vi
      .fn<(options: SyncOptions) => Promise<SyncResult>>()
      .mockResolvedValueOnce(resultOf([specOf(ALICE, "gone", 1), specOf(BOB, "kept", 1)]))
      .mockResolvedValueOnce(resultOf([specOf(ALICE, "gone", 1)]));
    const deletions = vi.fn(async () => [deletionOf(ALICE, "gone", 5)]);
    const corpus = createCorpus({ ...offline, sync, deletions, warm: () => {}, refreshMs: 1000 });

    await corpus.start();
    expect(corpus.specs()?.map((spec) => spec.identifier)).toEqual(["kept"]);

    await vi.advanceTimersByTimeAsync(1000);
    expect(corpus.spec(ALICE, "gone")).toBeUndefined();
  });

  it("knows the requests the database kept before the relays are asked again", async () => {
    const corpus = createCorpus({
      ...offline,
      sync: () => new Promise<SyncResult>(() => {}),
      stored: async () => [
        specOf(BOB, "kept", 1).event,
        specOf(ALICE, "gone", 1).event,
        deletionOf(ALICE, "gone", 5),
      ],
      warm: () => {},
    });

    await corpus.start();
    expect(corpus.specs()?.map((spec) => spec.identifier)).toEqual(["kept"]);
  });

  it("keeps a revision published after the request", async () => {
    const corpus = createCorpus({
      ...offline,
      sync: async () => resultOf([specOf(ALICE, "back", 9)]),
      deletions: async () => [deletionOf(ALICE, "back", 5)],
      warm: () => {},
    });

    await corpus.start();
    expect(corpus.spec(ALICE, "back")).toBeDefined();
  });

  it("ignores a request about somebody else's document", async () => {
    const corpus = createCorpus({
      ...offline,
      sync: async () => resultOf([specOf(ALICE, "mine", 1)]),
      deletions: async () => [{ ...deletionOf(ALICE, "mine", 5), pubkey: BOB }],
      warm: () => {},
    });

    await corpus.start();
    expect(corpus.spec(ALICE, "mine")).toBeDefined();
  });

  it("asks by coordinate the first time, then only for what came since", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const deletions = vi.fn(async () => []);
    const corpus = createCorpus({
      ...offline,
      sync: async () => resultOf([specOf(ALICE, "nip-01", 1)]),
      deletions,
      warm: () => {},
      refreshMs: 1000,
    });

    await corpus.start();
    await vi.advanceTimersByTimeAsync(1000);
    const relays = relaySet(DEFAULT_RELAYS);
    expect(deletions).toHaveBeenNthCalledWith(1, {
      relays,
      since: undefined,
      coordinates: [`${SPEC_KIND}:${ALICE}:nip-01`],
    });
    expect(deletions).toHaveBeenNthCalledWith(2, {
      relays,
      since: 10_000 - 3600,
      coordinates: [],
    });
  });

  it("asks a relay it walks for the first time by coordinate, whatever the others were asked", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const deletions = vi.fn(async () => []);
    const relayLists = vi
      .fn<(pubkeys: string[]) => Promise<Map<string, RelayList>>>()
      .mockResolvedValueOnce(new Map())
      .mockResolvedValue(new Map([[ALICE, { write: [OUTBOX], read: [] }]]));
    const corpus = createCorpus({
      ...offline,
      sync: async () => resultOf([specOf(ALICE, "nip-01", 1)]),
      deletions,
      relayLists,
      warm: () => {},
      refreshMs: 1000,
    });

    await corpus.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(deletions).toHaveBeenCalledWith({
      relays: relaySet(DEFAULT_RELAYS),
      since: 10_000 - 3600,
      coordinates: [],
    });
    expect(deletions).toHaveBeenCalledWith({
      relays: [OUTBOX],
      since: undefined,
      coordinates: [`${SPEC_KIND}:${ALICE}:nip-01`],
    });
  });
});

describe("hasTag", () => {
  it("matches a tag value exactly, as a relay does", () => {
    const spec = specOf(ALICE, "nip-01", 1);
    expect(hasTag(spec, "t", "nostr")).toBe(true);
    expect(hasTag(spec, "t", "Nostr")).toBe(false);
    expect(hasTag(spec, "d", "nip-01")).toBe(true);
  });
});

describe("take", () => {
  it("holds a document the database just kept, before any walk", () => {
    const corpus = createCorpus({ ...offline, sync: async () => resultOf([]), warm: () => {} });
    const spec = specOf(ALICE, "nip-01", 1);

    corpus.take([spec.event]);

    expect(corpus.spec(ALICE, "nip-01")?.event.id).toBe(spec.event.id);
  });

  it("keeps the newest revision whichever arrives first", () => {
    const corpus = createCorpus({ ...offline, sync: async () => resultOf([]), warm: () => {} });
    const newer = specOf(ALICE, "nip-01", 2);

    corpus.take([newer.event]);
    corpus.take([specOf(ALICE, "nip-01", 1).event]);

    expect(corpus.spec(ALICE, "nip-01")?.event.id).toBe(newer.event.id);
  });

  it("lets a deletion request take a document, and keeps it out afterwards", () => {
    const corpus = createCorpus({ ...offline, sync: async () => resultOf([]), warm: () => {} });
    const spec = specOf(ALICE, "nip-01", 1);

    corpus.take([spec.event]);
    corpus.take([deletionOf(ALICE, "nip-01", 5)]);
    corpus.take([spec.event]);

    expect(corpus.spec(ALICE, "nip-01")).toBeUndefined();
  });

  it("leaves alone what is not a document, and a request from another key", () => {
    const corpus = createCorpus({ ...offline, sync: async () => resultOf([]), warm: () => {} });
    const spec = specOf(ALICE, "nip-01", 1);

    corpus.take([spec.event, { ...spec.event, id: "9".repeat(64), kind: 1 }]);
    corpus.take([{ ...deletionOf(ALICE, "nip-01", 5), pubkey: BOB }]);

    expect(corpus.spec(ALICE, "nip-01")?.event.id).toBe(spec.event.id);
  });
});
