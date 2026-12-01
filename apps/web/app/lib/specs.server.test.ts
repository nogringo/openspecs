import { afterEach, describe, expect, it, vi } from "vitest";

const nostr = vi.hoisted(() => ({ fetchSpec: vi.fn(), fetchSpecs: vi.fn() }));
const held = vi.hoisted(() => ({ specs: [] as unknown[], read: true }));

vi.mock("@openspecs/nostr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openspecs/nostr")>()),
  ...nostr,
}));

vi.mock("./corpus.server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./corpus.server")>();
  type Held = import("@openspecs/nostr").Spec;
  return {
    ...actual,
    corpus: {
      start: () => Promise.resolve(),
      spec: (pubkey: string, identifier: string) =>
        (held.specs as Held[]).find(
          (spec) => spec.pubkey === pubkey && spec.identifier === identifier,
        ),
      specs: () => (held.read ? (held.specs as Held[]) : undefined),
    },
  };
});

import { parseSpec, SPEC_KIND, type Spec } from "@openspecs/nostr";
import { LISTING_WINDOW, loadAllSpecs, loadSpec, loadSpecs } from "./specs.server";

const ALICE = "1336a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";
const BOB = "2446a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";

let ids = 0;

const specOf = (
  pubkey: string,
  identifier: string,
  createdAt: number,
  tags: string[][] = [],
  content = "A paragraph long enough to be read as a document of its own.",
): Spec => {
  ids += 1;
  const spec = parseSpec({
    id: ids.toString(16).padStart(64, "0"),
    pubkey,
    created_at: createdAt,
    kind: SPEC_KIND,
    tags: [["d", identifier], ...tags],
    content,
    sig: "b".repeat(128),
  });
  if (spec === null) throw new Error("the fixture does not parse as a document");
  return spec;
};

afterEach(() => {
  nostr.fetchSpec.mockReset();
  nostr.fetchSpecs.mockReset();
  held.specs = [];
  held.read = true;
});

describe("loadSpecs", () => {
  it("answers from the corpus, newest first, without asking the relays", async () => {
    held.specs = [
      specOf(ALICE, "old", 1, [["t", "nostr"]]),
      specOf(BOB, "new", 3, [["t", "nostr"]]),
      specOf(BOB, "other", 2, [["t", "git"]]),
      specOf(ALICE, "blank", 4, [["t", "nostr"]], ""),
      specOf(BOB, "removed", 5, [["t", "nostr"]], "(test event removed)"),
    ];

    const cards = await loadSpecs({ topic: "nostr" }, 10);
    expect(cards.map((card) => card.identifier)).toEqual(["new", "old"]);
    expect(nostr.fetchSpecs).not.toHaveBeenCalled();
  });

  it("filters on the kind a document covers", async () => {
    held.specs = [specOf(ALICE, "dm", 1, [["k", "14"]]), specOf(ALICE, "note", 1, [["k", "1"]])];

    const cards = await loadSpecs({ kind: 14 }, 10);
    expect(cards.map((card) => card.identifier)).toEqual(["dm"]);
  });

  it("serves an author's shelf from the corpus alone", async () => {
    held.specs = [specOf(ALICE, "mine", 1), specOf(BOB, "theirs", 1)];

    const cards = await loadSpecs({ author: ALICE }, 10);
    expect(cards.map((card) => card.identifier)).toEqual(["mine"]);
    expect(nostr.fetchSpecs).not.toHaveBeenCalled();
  });

  it("lists nothing while the corpus has not been read, rather than asking the relays", async () => {
    held.read = false;

    await expect(loadSpecs({ topic: "unread" }, 10)).resolves.toEqual([]);
    expect(nostr.fetchSpecs).not.toHaveBeenCalled();
  });
});

describe("loadAllSpecs", () => {
  it("lists the whole corpus, past the listing window", async () => {
    held.specs = Array.from({ length: LISTING_WINDOW + 1 }, (_, index) =>
      specOf(ALICE, `doc-${index}`, index),
    );

    const cards = await loadAllSpecs();
    expect(cards).toHaveLength(LISTING_WINDOW + 1);
    expect(nostr.fetchSpecs).not.toHaveBeenCalled();
  });

  it("lists nothing when the corpus could not be read", async () => {
    held.read = false;

    await expect(loadAllSpecs()).resolves.toEqual([]);
    expect(nostr.fetchSpecs).not.toHaveBeenCalled();
  });
});

describe("loadSpec", () => {
  it("serves a document the corpus holds, and asks no relay", async () => {
    held.specs = [specOf(ALICE, "held", 1)];

    const cached = await loadSpec(ALICE, "held");
    expect(cached?.page.identifier).toBe("held");
    expect(nostr.fetchSpec).not.toHaveBeenCalled();
  });

  it("finds nothing the corpus does not hold, without asking the relays", async () => {
    nostr.fetchSpec.mockResolvedValue(specOf(ALICE, "elsewhere", 1));

    await expect(loadSpec(ALICE, "elsewhere")).resolves.toBeNull();
    expect(nostr.fetchSpec).not.toHaveBeenCalled();
  });

  it("serves the revision the corpus holds now, not the one it rendered before", async () => {
    held.specs = [specOf(ALICE, "revised", 1, [], "Held.")];
    expect((await loadSpec(ALICE, "revised"))?.event.content).toBe("Held.");

    held.specs = [specOf(ALICE, "revised", 2, [], "Revised.")];
    expect((await loadSpec(ALICE, "revised"))?.event.content).toBe("Revised.");
  });
});
