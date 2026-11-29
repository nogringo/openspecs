import type { NostrEvent } from "@openspecs/nostr";
import { matchFilter } from "nostr-tools/filter";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, describe, expect, it, vi } from "vitest";

const nostr = vi.hoisted(() => ({ fetchProfiles: vi.fn() }));
const store = vi.hoisted(() => ({ events: [] as NostrEvent[], stalled: false }));

vi.mock("@openspecs/nostr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openspecs/nostr")>()),
  ...nostr,
}));

vi.mock("./store.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.server")>()),
  storedEvents: (filter: Parameters<typeof matchFilter>[0]) =>
    store.stalled
      ? new Promise(() => {})
      : Promise.resolve(store.events.filter((event) => matchFilter(filter, event))),
}));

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
  store.stalled = false;
  vi.useRealTimers();
});

describe("loadAuthors", () => {
  it("draws the profile this server kept, and asks no indexer", async () => {
    store.events = [profileEvent("kept", 10)];

    expect((await loadAuthors([pubkey]))[pubkey]?.name).toBe("kept");
    expect(nostr.fetchProfiles).not.toHaveBeenCalled();
  });

  it("takes the profile written last", async () => {
    store.events = [profileEvent("older", 10), profileEvent("newer", 20)];

    expect((await loadAuthors([pubkey]))[pubkey]?.name).toBe("newer");
  });

  it("draws a key it never read as itself", async () => {
    expect(await loadAuthors([pubkey])).toEqual({});
    expect(nostr.fetchProfiles).not.toHaveBeenCalled();
  });

  it("does not wait on a database that stalls", async () => {
    vi.useFakeTimers();
    store.stalled = true;

    const authors = loadAuthors([pubkey]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await authors).toEqual({});
  });
});
