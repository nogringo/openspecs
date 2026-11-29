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

import { discussionRelays } from "./relays.server";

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
  vi.useRealTimers();
});

describe("discussionRelays", () => {
  it("uses the list the indexers hold", async () => {
    store.events = [listEvent("wss://old-write.example", "wss://old-read.example")];
    nostr.fetchRelayList.mockResolvedValue({
      write: ["wss://write.example/"],
      read: ["wss://read.example/"],
    });

    expect(await discussionRelays(pubkey)).toEqual(["wss://read.example/", "wss://write.example/"]);
  });

  it("falls back on the list it kept when the indexers hold none", async () => {
    store.events = [listEvent("wss://write.example", "wss://read.example")];
    nostr.fetchRelayList.mockResolvedValue({ write: [], read: [] });

    expect(await discussionRelays(pubkey)).toEqual(["wss://read.example/", "wss://write.example/"]);
  });

  it("answers from the list it kept when the indexers are slow", async () => {
    vi.useFakeTimers();
    store.events = [listEvent("wss://write.example", "wss://read.example")];
    nostr.fetchRelayList.mockReturnValue(new Promise(() => {}));

    const relays = discussionRelays(pubkey);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await relays).toEqual(["wss://read.example/", "wss://write.example/"]);
  });
});
