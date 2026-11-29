import { afterEach, describe, expect, it, vi } from "vitest";

const nostr = vi.hoisted(() => ({ fetchSpecs: vi.fn() }));
const held = vi.hoisted(() => ({ specs: undefined as unknown[] | undefined }));

vi.mock("@openspecs/nostr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openspecs/nostr")>()),
  ...nostr,
}));

vi.mock("./corpus.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./corpus.server")>()),
  corpus: { specs: () => held.specs },
}));

import { parseSpec, SPEC_KIND, type Spec } from "@openspecs/nostr";
import { loadCopies } from "./copies.server";
import { toPage } from "./spec-page";
import type { CachedSpec } from "./specs.server";

const SHOWN = "1336a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";
const OTHER = "2446a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";
const BODY = "One paragraph that stays.\n\nAnother that both keep.\n\nA third, as written here.";

const specOf = (pubkey: string, id: string, content: string): Spec => {
  const spec = parseSpec({
    id: id.padEnd(64, "0"),
    pubkey,
    created_at: 1,
    kind: SPEC_KIND,
    tags: [
      ["d", "nip-07"],
      ["title", "NIP-07"],
    ],
    content,
    sig: "b".repeat(128),
  });
  if (spec === null) throw new Error("the fixture does not parse as a document");
  return spec;
};

const cachedOf = (spec: Spec): CachedSpec => ({ page: toPage(spec), event: spec.event });

afterEach(() => {
  nostr.fetchSpecs.mockReset();
  held.specs = undefined;
});

describe("loadCopies", () => {
  it("finds another key's copy and marks where it departs from the served revision", async () => {
    const shown = specOf(SHOWN, "a1", BODY);
    const other = specOf(OTHER, "b1", BODY.replace("as written here", "as rewritten there"));
    held.specs = [shown, other];

    const known = await loadCopies(cachedOf(shown));

    expect(known?.eventId).toBe(shown.event.id);
    expect(known?.copies.map((copy) => copy.pubkey)).toEqual([OTHER]);
    expect(known?.standings[`${OTHER}:nip-07`]).toEqual({ kind: "kin", places: 1 });
    expect(known?.spots.map((spot) => spot.element)).toEqual([2]);
    expect(nostr.fetchSpecs).not.toHaveBeenCalled();
  });

  it("leaves the copies to the browser while the corpus has not been read", async () => {
    const shown = specOf(SHOWN, "a2", BODY);

    await expect(loadCopies(cachedOf(shown))).resolves.toBeNull();
    expect(nostr.fetchSpecs).not.toHaveBeenCalled();
  });
});
