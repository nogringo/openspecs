import { afterEach, describe, expect, it, vi } from "vitest";

const nostr = vi.hoisted(() => ({ fetchProfiles: vi.fn() }));
const store = vi.hoisted(() => ({
  events: [] as import("@openspecs/nostr").NostrEvent[],
  stalls: (_filter: { kinds?: number[] }): boolean => false,
}));

vi.mock("@openspecs/nostr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openspecs/nostr")>()),
  ...nostr,
}));

vi.mock("./store.server", async (importOriginal) => {
  const { matchFilter } = await import("nostr-tools/filter");
  return {
    ...(await importOriginal<typeof import("./store.server")>()),
    storedEvents: async (filter: Parameters<typeof matchFilter>[0]) =>
      store.stalls(filter)
        ? new Promise(() => {})
        : store.events.filter((event) => matchFilter(filter, event)),
  };
});

import { buildComment, COMMENT_KIND, type NostrEvent, SPEC_KIND, toNpub } from "@openspecs/nostr";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { hasCommented, loadDiscussion } from "./discussion.server";

const authorKey = generateSecretKey();
const readerKey = generateSecretKey();
const author = getPublicKey(authorKey);
const reader = getPublicKey(readerKey);
const namedKey = generateSecretKey();
const named = getPublicKey(namedKey);

const pageOf = (eventId: string) => ({ pubkey: author, identifier: "a-specification", eventId });
const ROOT = { coordinate: `${SPEC_KIND}:${author}:a-specification`, pubkey: author };

const comment = (content: string): NostrEvent =>
  finalizeEvent({ ...buildComment({ root: ROOT, content }), created_at: 10 }, readerKey);

const profileOf = (key: Uint8Array, name: string): NostrEvent =>
  finalizeEvent({ kind: 0, content: JSON.stringify({ name }), tags: [], created_at: 1 }, key);

afterEach(() => {
  nostr.fetchProfiles.mockReset();
  store.events = [];
  store.stalls = () => false;
  vi.useRealTimers();
});

describe("loadDiscussion", () => {
  it("hands over what this server kept, with the names of who wrote and who is named", async () => {
    const said = comment(`thanks nostr:${toNpub(named)}`);
    store.events = [said, profileOf(readerKey, "reader"), profileOf(namedKey, "named")];

    const known = await loadDiscussion(pageOf("a".repeat(64)));

    expect(known?.coordinate).toBe(ROOT.coordinate);
    expect(known?.events).toEqual([said]);
    expect(Object.keys(known?.authors ?? {}).sort()).toEqual([reader, named].sort());
    expect(nostr.fetchProfiles).not.toHaveBeenCalled();
  });

  it("finds a kept reply that names nothing but the comment it answers", async () => {
    const said = comment("said");
    const reply = finalizeEvent(
      {
        kind: COMMENT_KIND,
        content: "answered",
        tags: [
          ["e", said.id],
          ["k", String(COMMENT_KIND)],
        ],
        created_at: 11,
      },
      authorKey,
    );
    store.events = [said, reply];

    const known = await loadDiscussion(pageOf("b".repeat(64)));
    expect(known?.events.map((event) => event.id).sort()).toEqual([said.id, reply.id].sort());
  });

  it("serves nothing when this server kept nothing", async () => {
    await expect(loadDiscussion(pageOf("c".repeat(64)))).resolves.toBeNull();
  });

  it("does not hold the page for a database that does not answer", async () => {
    vi.useFakeTimers();
    store.stalls = () => true;

    const known = loadDiscussion(pageOf("d".repeat(64)));
    await vi.advanceTimersByTimeAsync(1000);
    await expect(known).resolves.toBeNull();
  });

  it("serves the conversation without names rather than holding the page for them", async () => {
    vi.useFakeTimers();
    store.events = [comment("said")];
    store.stalls = (filter) => filter.kinds?.includes(0) ?? false;

    const known = loadDiscussion(pageOf("e".repeat(64)));
    await vi.advanceTimersByTimeAsync(1000);
    await expect(known).resolves.toMatchObject({ authors: {} });
  });
});

describe("hasCommented", () => {
  it("knows a key by a comment it signed, and not by a profile alone", async () => {
    store.events = [comment("said"), profileOf(namedKey, "named")];

    expect(await hasCommented(reader)).toBe(true);
    expect(await hasCommented(named)).toBe(false);
  });

  it("answers no rather than holding the page for a database that does not answer", async () => {
    vi.useFakeTimers();
    store.events = [comment("said")];
    store.stalls = () => true;

    const known = hasCommented(reader);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(known).resolves.toBe(false);
  });
});
