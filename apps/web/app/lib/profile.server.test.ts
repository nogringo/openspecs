import type { NostrEvent } from "@openspecs/nostr";
import { matchFilter } from "nostr-tools/filter";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, describe, expect, it, vi } from "vitest";

const nostr = vi.hoisted(() => ({ fetchProfiles: vi.fn() }));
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

import { selectProfiles } from "@openspecs/nostr";
import { loadAuthors } from "./profile.server";

const key = generateSecretKey();
const pubkey = getPublicKey(key);

const profileEvent = (name: string, createdAt: number): NostrEvent =>
  finalizeEvent(
    { kind: 0, created_at: createdAt, tags: [], content: JSON.stringify({ name }) },
    key,
  );

afterEach(() => {
  nostr.fetchProfiles.mockReset();
  store.events = [];
  vi.useRealTimers();
});

describe("loadAuthors", () => {
  it("draws a profile the indexers no longer hold from what was kept", async () => {
    store.events = [profileEvent("kept", 10)];
    nostr.fetchProfiles.mockResolvedValue(new Map());

    expect((await loadAuthors([pubkey]))[pubkey]?.name).toBe("kept");
  });

  it("takes the profile written last, whichever side read it", async () => {
    store.events = [profileEvent("older", 10)];
    nostr.fetchProfiles.mockResolvedValue(selectProfiles([profileEvent("newer", 20)]));
    expect((await loadAuthors([pubkey]))[pubkey]?.name).toBe("newer");

    store.events = [profileEvent("newer", 30)];
    nostr.fetchProfiles.mockResolvedValue(selectProfiles([profileEvent("stale", 20)]));
    expect((await loadAuthors([pubkey]))[pubkey]?.name).toBe("newer");
  });

  it("answers from what was kept when the indexers are slow", async () => {
    vi.useFakeTimers();
    store.events = [profileEvent("kept", 10)];
    nostr.fetchProfiles.mockReturnValue(new Promise(() => {}));

    const authors = loadAuthors([pubkey]);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await authors)[pubkey]?.name).toBe("kept");
  });
});
