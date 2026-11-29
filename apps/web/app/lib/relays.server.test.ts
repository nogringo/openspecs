import type { NostrEvent } from "@openspecs/nostr";
import { matchFilter } from "nostr-tools/filter";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, describe, expect, it, vi } from "vitest";

const nostr = vi.hoisted(() => ({ fetchRelayList: vi.fn() }));
const store = vi.hoisted(() => ({ events: [] as NostrEvent[] }));

vi.mock("@openspecs/nostr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openspecs/nostr")>()),
  ...nostr,
}));

vi.mock("./store.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.server")>()),
  storedEvents: async (filter: Parameters<typeof matchFilter>[0]) =>
    store.events.filter((event) => matchFilter(filter, event)),
}));

import { discussionRelays, rebroadcastRelays } from "./relays.server";

const key = generateSecretKey();
const pubkey = getPublicKey(key);

const listEvent = (write: string, read: string): NostrEvent =>
  finalizeEvent(
    {
      kind: 10002,
      created_at: 10,
      tags: [
        ["r", write, "write"],
        ["r", read, "read"],
      ],
      content: "",
    },
    key,
  );

afterEach(() => {
  nostr.fetchRelayList.mockReset();
  store.events = [];
});

describe("discussionRelays", () => {
  it("hands over both sides of the list this server kept, and asks no indexer", async () => {
    store.events = [listEvent("wss://write.example", "wss://read.example")];

    expect(await discussionRelays(pubkey)).toEqual(["wss://read.example/", "wss://write.example/"]);
    expect(nostr.fetchRelayList).not.toHaveBeenCalled();
  });

  it("hands over nothing for an author whose list it never read", async () => {
    expect(await discussionRelays(pubkey)).toEqual([]);
    expect(nostr.fetchRelayList).not.toHaveBeenCalled();
  });
});

describe("rebroadcastRelays", () => {
  it("puts the author's own write relays first", async () => {
    store.events = [listEvent("wss://write.example", "wss://read.example")];

    expect((await rebroadcastRelays(pubkey))[0]).toBe("wss://write.example/");
  });
});
