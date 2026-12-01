import { afterEach, describe, expect, it, vi } from "vitest";

const held = vi.hoisted(() => ({ specs: [] as unknown[], read: true }));

vi.mock("./corpus.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./corpus.server")>()),
  corpus: {
    start: () => Promise.resolve(),
    spec: () => undefined,
    specs: () => (held.read ? held.specs : undefined),
  },
}));

import { parseSpec, SPEC_KIND, type Spec } from "@openspecs/nostr";
import { searchSpecs } from "./search.server";

const ALICE = "1336a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";

let ids = 0;

const specOf = (identifier: string, tags: string[][], content: string): Spec => {
  ids += 1;
  const spec = parseSpec({
    id: ids.toString(16).padStart(64, "0"),
    pubkey: ALICE,
    created_at: ids,
    kind: SPEC_KIND,
    tags: [["d", identifier], ...tags],
    content,
    sig: "b".repeat(128),
  });
  if (spec === null) throw new Error("the fixture does not parse as a document");
  return spec;
};

const asked = { page: 1, pageSize: 20, topicsShown: 5 };

const DM = "A direct message is sealed, then wrapped, before any relay sees it.";
const RELAY = "A relay keeps the events it is sent and answers what it is asked.";
const ELSEWHERE = "Nothing to see here, this document is about something else.";

afterEach(() => {
  held.specs = [];
  held.read = true;
});

describe("searchSpecs", () => {
  it("answers from the corpus, without the bodies", async () => {
    held.specs = [
      specOf("dm", [["t", "chat"]], DM),
      specOf("other", [], ELSEWHERE),
      specOf("blank", [], ""),
      specOf("removed", [], "(test event removed)"),
    ];

    const found = await searchSpecs({ ...asked, query: "direct message" });
    expect(found.rows.map((row) => row.identifier)).toEqual(["dm"]);
    expect(found.rows[0]?.excerpt).toBe(DM);
    expect(found.rows[0]).not.toHaveProperty("content");
    expect(found.documents).toBe(2);
  });

  it("offers the topics of what it found", async () => {
    held.specs = [specOf("a", [["t", "chat"]], RELAY), specOf("b", [["t", "media"]], ELSEWHERE)];

    const found = await searchSpecs({ ...asked, query: "relay" });
    expect(found.topics).toEqual(["chat"]);
  });

  it("narrows on the topic and the kind before searching", async () => {
    held.specs = [
      specOf(
        "a",
        [
          ["t", "chat"],
          ["k", "14"],
        ],
        RELAY,
      ),
      specOf("b", [["t", "chat"]], RELAY),
      specOf("c", [["k", "14"]], RELAY),
    ];

    const found = await searchSpecs({ ...asked, query: "relay", topic: "chat", kind: 14 });
    expect(found.rows.map((row) => row.identifier)).toEqual(["a"]);
  });

  it("pages the results", async () => {
    held.specs = Array.from({ length: 5 }, (_, index) => specOf(`d${index}`, [], RELAY));

    const found = await searchSpecs({ ...asked, query: "relay", page: 2, pageSize: 2 });
    expect(found.rows).toHaveLength(2);
    expect(found).toMatchObject({ results: 5, page: 2, pages: 3 });
  });

  it("says so while the corpus has not been read", async () => {
    held.read = false;

    const found = await searchSpecs({ ...asked, query: "relay" });
    expect(found).toMatchObject({ reading: true, rows: [] });
  });
});
