import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ publishTo: vi.fn(), destroy: vi.fn() }));

vi.mock("./publish", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./publish")>()),
  publishTo: mocks.publishTo,
  openPool: async () => ({ destroy: mocks.destroy }),
}));

const session = vi.hoisted(() => ({
  state: { pubkey: "1".repeat(64) as string | null, status: "ready" },
  listeners: [] as (() => void)[],
}));
vi.mock("./session", () => ({
  sessionState: () => session.state,
  subscribeSession: (listener: () => void) => {
    session.listeners.push(listener);
    return () => {};
  },
}));

vi.mock("./relay-trust", () => ({
  asReader: () => undefined,
  rememberAnswer: () => {},
  sessionAuth: () => async () => async () => ({}),
}));

import type { NostrEvent } from "@openspecs/nostr";
import {
  answerConsent,
  clearOutbox,
  consentState,
  enqueue,
  flush,
  handOver,
  OUTBOX_VERSION,
  parseOutbox,
  pendingParcels,
  startOutbox,
} from "./outbox";
import type { RelayResult } from "./publish";

const KEY = "openspecs:outbox";

const fakeStorage = (broken = false): Storage => {
  const held = new Map<string, string>();
  return {
    getItem: (key: string) => {
      if (broken) throw new Error("this browser is in a private window");
      return held.get(key) ?? null;
    },
    setItem: (key: string, value: string) => {
      if (broken) throw new Error("this browser is in a private window");
      held.set(key, value);
    },
    removeItem: (key: string) => {
      if (broken) throw new Error("this browser is in a private window");
      held.delete(key);
    },
    clear: () => held.clear(),
    key: () => null,
    length: 0,
  } as unknown as Storage;
};

const event = (id: string): NostrEvent => ({
  id: id.padStart(64, "0"),
  pubkey: "1".repeat(64),
  created_at: 1_700_000_000,
  kind: 7,
  tags: [["e", "d".repeat(64)]],
  content: "+",
  sig: "c".repeat(128),
});

const A = "wss://a.example";
const B = "wss://b.example";
const C = "wss://c.example";

/** What each relay says. Anything unnamed accepts. */
let answers: Record<string, Partial<RelayResult>> = {};

/** What each relay says once the signer has answered its challenge. Anything unnamed accepts. */
let signed: Record<string, Partial<RelayResult>> = {};

const stored = () => JSON.parse(localStorage.getItem(KEY) ?? "null");

const listening = new Map<string, () => void>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  vi.stubGlobal("localStorage", fakeStorage());
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("window", {
    addEventListener: (name: string, handler: () => void) => listening.set(name, handler),
  });
  clearOutbox();
  listening.clear();
  answers = {};
  signed = {};
  session.state = { pubkey: "1".repeat(64), status: "ready" };
  session.listeners = [];
  mocks.destroy.mockReset();
  mocks.publishTo.mockReset();
  mocks.publishTo.mockImplementation(
    async (
      _event,
      relays: string[],
      onResult?: (result: RelayResult) => void,
      options?: { pool?: unknown },
    ) => {
      const said = options?.pool === undefined ? answers : signed;
      const results = relays.map((relay) => ({
        relay,
        accepted: true,
        message: "accepted",
        ...said[relay],
      }));
      for (const result of results) onResult?.(result);
      return results;
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const sentTo = () => mocks.publishTo.mock.calls.map((call) => call[1] as string[]);

describe("enqueue", () => {
  it("writes the parcel down before any relay is tried", () => {
    mocks.publishTo.mockReturnValue(new Promise(() => {}));
    enqueue(event("1"), [A, B]);

    expect(stored()).toEqual({
      v: OUTBOX_VERSION,
      parcels: [{ event: event("1"), relays: [A, B], since: 1_700_000_000 }],
    });
  });

  it("delivers, and forgets a parcel every relay has taken", async () => {
    enqueue(event("1"), [A, B]);
    await flush();

    expect(sentTo()).toEqual([[A, B]]);
    expect(pendingParcels()).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("keeps only the relays that were not there, and tries them again later", async () => {
    answers = { [B]: { accepted: false, message: "not reached" } };
    enqueue(event("1"), [A, B, C]);
    await flush();

    expect(pendingParcels().map((parcel) => parcel.relays)).toEqual([[B]]);
    expect(stored().parcels[0].relays).toEqual([B]);

    answers = {};
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sentTo()).toEqual([[A, B, C], [B]]);
    expect(pendingParcels()).toEqual([]);
  });

  it("takes a refusal as an answer and a rate limit as a wait", async () => {
    answers = {
      [A]: { accepted: false, message: "blocked: not on this relay" },
      [B]: { accepted: false, message: "rate-limited: slow down" },
    };
    enqueue(event("1"), [A, B]);
    await flush();

    expect(pendingParcels().map((parcel) => parcel.relays)).toEqual([[B]]);
  });

  it("holds the same event once however often it is handed over", async () => {
    mocks.publishTo.mockReturnValue(new Promise(() => {}));
    enqueue(event("1"), [A]);
    enqueue(event("1"), [A, B]);
    expect(pendingParcels()).toHaveLength(1);
  });

  it("still delivers what this tab signed when storage is refused", async () => {
    vi.stubGlobal("localStorage", fakeStorage(true));
    clearOutbox();
    enqueue(event("1"), [A]);
    await flush();
    expect(sentTo()).toEqual([[A]]);
  });
});

describe("offline", () => {
  it("waits for the network and sends when it is back", async () => {
    vi.stubGlobal("navigator", { onLine: false });
    startOutbox();
    enqueue(event("1"), [A]);
    await flush();
    expect(mocks.publishTo).not.toHaveBeenCalled();
    expect(stored().parcels).toHaveLength(1);

    vi.stubGlobal("navigator", { onLine: true });
    listening.get("online")?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTo()).toEqual([[A]]);
    expect(pendingParcels()).toEqual([]);
  });
});

describe("startOutbox", () => {
  it("sends what the last visit left behind", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        v: OUTBOX_VERSION,
        parcels: [{ event: event("1"), relays: [A], since: 1_700_000_000 }],
      }),
    );
    startOutbox();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTo()).toEqual([[A]]);
  });

  it("gives up on a parcel a day old", async () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        v: OUTBOX_VERSION,
        parcels: [{ event: event("1"), relays: [A], since: 1_700_000_000 - 24 * 60 * 60 }],
      }),
    );
    startOutbox();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.publishTo).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("runs one round at a time and follows it with the parcel signed meanwhile", async () => {
    let release: () => void = () => {};
    mocks.publishTo.mockImplementationOnce(
      (_event, relays: string[], onResult?: (result: RelayResult) => void) =>
        new Promise<RelayResult[]>((resolve) => {
          release = () => {
            const results = relays.map((relay) => ({ relay, accepted: true, message: "ok" }));
            for (const result of results) onResult?.(result);
            resolve(results);
          };
        }),
    );
    enqueue(event("1"), [A]);
    enqueue(event("2"), [B]);
    expect(mocks.publishTo).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentTo()).toEqual([[A], [B]]);
    expect(pendingParcels()).toEqual([]);
  });
});

describe("parseOutbox", () => {
  it("keeps what it can read and drops the rest", () => {
    expect(
      parseOutbox({
        v: OUTBOX_VERSION,
        parcels: [
          { event: event("1"), relays: [A, 3], since: 5.7 },
          { event: { kind: 7 }, relays: [A], since: 5 },
          { event: event("2"), relays: [], since: 5 },
          "nonsense",
        ],
      }),
    ).toEqual([{ event: event("1"), relays: [A], since: 5 }]);
  });

  it("reads nothing from another version or from noise", () => {
    expect(parseOutbox({ v: 0, parcels: [] })).toEqual([]);
    expect(parseOutbox("not an outbox")).toEqual([]);
    expect(parseOutbox(null)).toEqual([]);
  });
});

describe("a relay that asks who is writing", () => {
  const ASKS = { accepted: false, message: "auth-required: members only" } as const;

  it("waits for the reader, and is not tried again meanwhile", async () => {
    answers = { [B]: { ...ASKS, waitsFor: "reader" } };
    enqueue(event("1"), [A, B]);
    await flush();

    expect(pendingParcels()).toEqual([
      { event: event("1"), relays: [], since: 1_700_000_000, waiting: [B] },
    ]);
    expect(consentState().asking).toEqual([B]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(sentTo()).toEqual([[A, B]]);
  });

  it("goes to the signer on a yes, with every event for it down one socket", async () => {
    handOver(event("1"), B, "reader");
    handOver(event("2"), B, "reader");
    answerConsent(B, true);
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTo()).toEqual([[B], [B]]);
    const [first, second] = mocks.publishTo.mock.calls.map((call) => call[3]?.pool);
    expect(first).toBeDefined();
    expect(second).toBe(first);
    expect(mocks.destroy).toHaveBeenCalledTimes(1);
    expect(consentState().answered.get(B)).toMatchObject({ relay: B, accepted: true });
    expect(pendingParcels()).toEqual([]);
  });

  it("is let go on a no, with nothing sent", async () => {
    handOver(event("1"), B, "reader");
    answerConsent(B, false);
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTo()).toEqual([]);
    expect(consentState()).toMatchObject({ asking: [], signing: [] });
    expect(pendingParcels()).toEqual([]);
  });

  it("reads as waiting on the signer until the relay has answered", () => {
    mocks.publishTo.mockReturnValue(new Promise(() => {}));
    handOver(event("1"), B, "signer");
    expect(consentState()).toMatchObject({ asking: [], signing: [B] });
  });

  it("holds nothing else while the signer takes its time", async () => {
    mocks.publishTo.mockImplementationOnce(() => new Promise(() => {}));
    handOver(event("1"), B, "signer");
    await vi.advanceTimersByTimeAsync(0);
    enqueue(event("2"), [A]);
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTo()).toEqual([[B], [A]]);
    expect(pendingParcels().map((parcel) => parcel.event.id)).toEqual([event("1").id]);
  });

  it("lets go of everything waiting on a relay whose challenge went unsigned", async () => {
    signed = { [B]: ASKS };
    handOver(event("1"), B, "signer");
    handOver(event("2"), B, "signer");
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTo()).toEqual([[B]]);
    expect(pendingParcels()).toEqual([]);
    expect(consentState().answered.get(B)).toMatchObject({ accepted: false });
  });

  it("gives a relay that was not there back to the rounds", async () => {
    signed = { [B]: { accepted: false, message: "not reached" } };
    handOver(event("1"), B, "signer");
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTo()).toEqual([[B], [B]]);
    expect(mocks.publishTo.mock.calls[1]?.[3]?.pool).toBeUndefined();
    expect(pendingParcels()).toEqual([]);
  });

  it("in the background, waits for a signer somebody has opened", async () => {
    session.state = { pubkey: "1".repeat(64), status: "locked" };
    answers = { [B]: { ...ASKS, waitsFor: "signer" } };
    startOutbox();
    enqueue(event("1"), [B]);
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTo()).toEqual([[B]]);
    expect(consentState().signing).toEqual([B]);

    session.state = { pubkey: "1".repeat(64), status: "ready" };
    for (const listener of session.listeners) listener();
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTo()).toEqual([[B], [B]]);
    expect(pendingParcels()).toEqual([]);
  });

  it("is still waiting on the next visit", () => {
    const parcels = parseOutbox({
      v: OUTBOX_VERSION,
      parcels: [
        { event: event("1"), relays: [], since: 1_700_000_000, waiting: [B, 7], signing: [C] },
      ],
    });
    expect(parcels).toEqual([
      { event: event("1"), relays: [], since: 1_700_000_000, waiting: [B], signing: [C] },
    ]);
  });
});

describe("a relay handed over while a round runs", () => {
  it("is kept for the next round rather than lost with the first", async () => {
    let answer: (results: RelayResult[]) => void = () => {};
    mocks.publishTo.mockImplementationOnce(
      (_event, relays: string[], onResult?: (result: RelayResult) => void) =>
        new Promise<RelayResult[]>((resolve) => {
          answer = (results) => {
            for (const result of results) onResult?.(result);
            resolve(results);
          };
        }).then(() => relays.map((relay) => ({ relay, accepted: true, message: "" }))),
    );

    enqueue(event("1"), [A]);
    enqueue(event("1"), [B]);
    answer([{ relay: A, accepted: true, message: "" }]);
    await vi.advanceTimersByTimeAsync(0);

    expect(sentTo()).toEqual([[A], [B]]);
    expect(pendingParcels()).toEqual([]);
  });
});
