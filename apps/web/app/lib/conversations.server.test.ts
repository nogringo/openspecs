import {
  buildComment,
  buildReaction,
  COMMENT_KIND,
  CONVERSATION_RELAYS,
  type NostrEvent,
  parseSpec,
  type RelayList,
  relaySet,
  SPEC_KIND,
  type Spec,
  toCoordinate,
  toNpub,
} from "@openspecs/nostr";
import { type Filter, matchFilter } from "nostr-tools/filter";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createConversations } from "./conversations.server";

const aliceKey = generateSecretKey();
const bobKey = generateSecretKey();
const readerKey = generateSecretKey();
const ALICE = getPublicKey(aliceKey);
const ALICE_RELAY = relaySet(["wss://alice.example"])[0] ?? "";

const specOf = (key: Uint8Array, identifier: string): Spec => {
  const spec = parseSpec(
    finalizeEvent(
      { kind: SPEC_KIND, content: "Body.", tags: [["d", identifier]], created_at: 1 },
      key,
    ),
  );
  if (spec === null) throw new Error("the fixture does not parse as a document");
  return spec;
};

const commentOn = (spec: Spec, content: string, at = 10): NostrEvent =>
  finalizeEvent(
    {
      ...buildComment({ root: { coordinate: toCoordinate(spec), pubkey: spec.pubkey }, content }),
      created_at: at,
    },
    readerKey,
  );

/** A reply some clients publish: no root scope, only the comment it answers. */
const bareReplyTo = (parent: NostrEvent, at = 11): NostrEvent =>
  finalizeEvent(
    {
      kind: COMMENT_KIND,
      content: "answered",
      tags: [
        ["e", parent.id],
        ["k", String(COMMENT_KIND)],
      ],
      created_at: at,
    },
    aliceKey,
  );

type Call = { relays: string[]; filter: Filter };

const relaysHolding = (held: Record<string, NostrEvent[]>) => {
  const calls: Call[] = [];
  const answered = new Set<string>();
  const ask = async (relays: string[], filter: Filter): Promise<NostrEvent[]> => {
    calls.push({ relays, filter });
    const found = relays.flatMap((relay) =>
      (held[relay] ?? []).filter((event) => matchFilter(filter, event)),
    );
    for (const event of found) answered.add(event.id);
    return found;
  };
  return { ask, calls, answered };
};

const noLists = async () => new Map<string, RelayList>();
const noProfiles = async () => new Map();

const conversationRelay = CONVERSATION_RELAYS[0] ?? "";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-29T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("conversations", () => {
  it("reads the profiles of who comments, and of who they name", async () => {
    const nip01 = specOf(aliceKey, "nip-01");
    const named = getPublicKey(bobKey);
    const said = commentOn(nip01, `ask nostr:${toNpub(named)}`);
    const relays = relaysHolding({ [conversationRelay]: [said] });
    const profiles = vi.fn(async (_pubkeys: string[]) => new Map());

    await createConversations({ ask: relays.ask, relayLists: noLists, profiles }).sweep([nip01]);

    expect(profiles).toHaveBeenCalledTimes(1);
    expect(profiles.mock.calls[0]?.[0]?.sort()).toEqual([said.pubkey, named].sort());
  });

  it("reads the conversation of every document, replies naming no document included", async () => {
    const nip01 = specOf(aliceKey, "nip-01");
    const other = specOf(bobKey, "other");
    const said = commentOn(nip01, "said");
    const reply = bareReplyTo(said);
    const elsewhere = commentOn(other, "elsewhere");
    const liked = finalizeEvent(
      {
        ...buildReaction({ id: said.id, pubkey: said.pubkey, kind: COMMENT_KIND }),
        created_at: 12,
      },
      bobKey,
    );
    const relays = relaysHolding({ [conversationRelay]: [said, reply, elsewhere, liked] });

    await createConversations({ ask: relays.ask, relayLists: noLists, profiles: noProfiles }).sweep(
      [nip01, other],
    );

    expect([...relays.answered].sort()).toEqual([said.id, reply.id, elsewhere.id, liked.id].sort());
    const scoped = relays.calls.filter((call) => call.filter["#A"]);
    expect(scoped).toHaveLength(1);
    expect(scoped[0]?.filter["#A"]?.sort()).toEqual(
      [toCoordinate(nip01), toCoordinate(other)].sort(),
    );
  });

  it("then asks only what changed, replies to what it found before included", async () => {
    const nip01 = specOf(aliceKey, "nip-01");
    const said = commentOn(nip01, "said");
    const relays = relaysHolding({ [conversationRelay]: [said] });
    const conversations = createConversations({
      ask: relays.ask,
      relayLists: noLists,
      profiles: noProfiles,
    });

    await conversations.sweep([nip01]);
    const firstAt = Math.floor(Date.now() / 1000);
    relays.calls.length = 0;
    vi.advanceTimersByTime(60_000);
    await conversations.sweep([nip01]);

    expect(relays.calls.length).toBeGreaterThan(0);
    expect(relays.calls.every((call) => call.filter.since === firstAt - 3600)).toBe(true);
    expect(relays.calls.some((call) => call.filter["#e"]?.includes(said.id))).toBe(true);
  });

  it("reads a document new to the corpus whole", async () => {
    const nip01 = specOf(aliceKey, "nip-01");
    const later = specOf(bobKey, "later");
    const relays = relaysHolding({});
    const conversations = createConversations({
      ask: relays.ask,
      relayLists: noLists,
      profiles: noProfiles,
    });

    await conversations.sweep([nip01]);
    relays.calls.length = 0;
    await conversations.sweep([nip01, later]);

    const aboutLater = relays.calls.filter((call) =>
      call.filter["#A"]?.includes(toCoordinate(later)),
    );
    expect(aboutLater).toHaveLength(1);
    expect(aboutLater[0]?.filter.since).toBeUndefined();
    expect(aboutLater[0]?.filter["#A"]).toEqual([toCoordinate(later)]);
  });

  it("reads everything whole again once a day", async () => {
    const nip01 = specOf(aliceKey, "nip-01");
    const relays = relaysHolding({});
    const conversations = createConversations({
      ask: relays.ask,
      relayLists: noLists,
      profiles: noProfiles,
    });

    await conversations.sweep([nip01]);
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    relays.calls.length = 0;
    await conversations.sweep([nip01]);

    expect(relays.calls.every((call) => call.filter.since === undefined)).toBe(true);
  });

  it("asks an author's own relays about their documents only", async () => {
    const nip01 = specOf(aliceKey, "nip-01");
    const other = specOf(bobKey, "other");
    const said = commentOn(nip01, "said");
    const relays = relaysHolding({ [ALICE_RELAY]: [said] });
    const relayLists = async () =>
      new Map<string, RelayList>([[ALICE, { write: [ALICE_RELAY], read: [] }]]);

    await createConversations({ ask: relays.ask, relayLists, profiles: noProfiles }).sweep([
      nip01,
      other,
    ]);

    const onAlice = relays.calls.filter((call) => call.relays.includes(ALICE_RELAY));
    expect(onAlice.length).toBeGreaterThan(0);
    expect(onAlice.every((call) => call.relays.length === 1)).toBe(true);
    expect(onAlice.flatMap((call) => call.filter["#A"] ?? [])).toEqual([toCoordinate(nip01)]);
    expect(relays.answered.has(said.id)).toBe(true);
  });

  it("leaves a sweep still running to finish rather than starting another", async () => {
    const nip01 = specOf(aliceKey, "nip-01");
    const ask = vi.fn(() => new Promise<NostrEvent[]>(() => {}));
    const conversations = createConversations({ ask, relayLists: noLists, profiles: noProfiles });

    const first = conversations.sweep([nip01]);
    const asked = ask.mock.calls.length;
    expect(conversations.sweep([nip01])).toBe(first);
    expect(ask.mock.calls.length).toBe(asked);
  });
});
