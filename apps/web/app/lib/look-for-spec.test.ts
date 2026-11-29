import { afterEach, describe, expect, it, vi } from "vitest";

const nostr = vi.hoisted(() => ({
  fetchSpec: vi.fn(),
  queryRelays: vi.fn(),
  writeRelaysOf: vi.fn(async () => [] as string[]),
}));

vi.mock("@openspecs/nostr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openspecs/nostr")>()),
  ...nostr,
}));

import { type NostrEvent, parseSpec, SPEC_KIND, type Spec } from "@openspecs/nostr";
import { lookForSpec } from "./look-for-spec";

const ALICE = "1336a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";
const BOB = "2446a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";
const COORDINATE = `${SPEC_KIND}:${ALICE}:nip-01`;

const spec = ((): Spec => {
  const parsed = parseSpec({
    id: "a".repeat(64),
    pubkey: ALICE,
    created_at: 10,
    kind: SPEC_KIND,
    tags: [["d", "nip-01"]],
    content: "Body.",
    sig: "b".repeat(128),
  });
  if (parsed === null) throw new Error("the fixture does not parse as a document");
  return parsed;
})();

const requestBy = (pubkey: string, createdAt: number): NostrEvent => ({
  id: "c".repeat(64),
  pubkey,
  created_at: createdAt,
  kind: 5,
  tags: [["a", COORDINATE]],
  content: "",
  sig: "b".repeat(128),
});

afterEach(() => {
  nostr.fetchSpec.mockReset();
  nostr.queryRelays.mockReset();
});

describe("lookForSpec", () => {
  it("finds the document the relays hold", async () => {
    nostr.fetchSpec.mockResolvedValue(spec);
    nostr.queryRelays.mockResolvedValue([]);

    expect((await lookForSpec(ALICE, "nip-01"))?.event.id).toBe(spec.event.id);
  });

  it("drops a revision its author asked to delete, which a relay kept anyway", async () => {
    nostr.fetchSpec.mockResolvedValue(spec);
    nostr.queryRelays.mockResolvedValue([requestBy(ALICE, 10)]);

    await expect(lookForSpec(ALICE, "nip-01")).resolves.toBeNull();
  });

  it("keeps a revision published after the request, or one somebody else asked about", async () => {
    nostr.fetchSpec.mockResolvedValue(spec);
    nostr.queryRelays.mockResolvedValue([requestBy(ALICE, 9), requestBy(BOB, 20)]);

    expect(await lookForSpec(ALICE, "nip-01")).not.toBeNull();
  });
});
