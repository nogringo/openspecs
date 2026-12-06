import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const pool = vi.hoisted(() => ({ publish: vi.fn(), destroy: vi.fn(), ensureRelay: vi.fn() }));
vi.mock("nostr-tools/pool", () => ({
  // Not an arrow: `new` on one throws, and this is constructed.
  SimplePool: function SimplePool() {
    return pool;
  },
}));

const session = vi.hoisted(() => ({ signer: vi.fn(), sessionState: vi.fn() }));
vi.mock("./session", () => session);

const trust = vi.hoisted(() => ({
  asReader: vi.fn(),
  rememberAnswer: vi.fn(),
  sessionAuth: vi.fn(),
}));
vi.mock("./relay-trust", () => trust);

import type { NostrEvent } from "@openspecs/nostr";
import { setNamesClient } from "./client-tag";
import { clearOutbox, consentState, pendingParcels } from "./outbox";
import {
  type AuthDraft,
  NO_ANSWER,
  NOT_REACHED,
  publishAnonymously,
  publishAsReader,
  publishTo,
  QUIET_AFTER_AUTH,
  signAndPublish,
  toResult,
  transient,
} from "./publish";
import { SessionMismatch, SessionMissing } from "./signer";
import { keySigner } from "./signer-key";

const RELAY = "wss://a.example";
const RELAYS = ["wss://a.example", "wss://b.example"];
const DRAFT = { kind: 1111, content: "a comment", tags: [["A", "30817:x:y"]] };

const secret = generateSecretKey();
const pubkey = getPublicKey(secret);

beforeEach(() => {
  pool.publish.mockReset();
  pool.destroy.mockReset();
  pool.publish.mockImplementation((relays: string[]) => relays.map(() => Promise.resolve("")));

  session.signer.mockReset();
  session.sessionState.mockReset();
  session.signer.mockResolvedValue(keySigner(secret));
  session.sessionState.mockReturnValue({ pubkey });

  trust.asReader.mockReset();
  pool.ensureRelay.mockReset();
  setNamesClient(false);
});

afterEach(() => {
  vi.restoreAllMocks();
  clearOutbox();
});

describe("toResult", () => {
  it("reports an acceptance, worded even when the relay says nothing", () => {
    expect(toResult(RELAY, { status: "fulfilled", value: "" })).toEqual({
      relay: RELAY,
      accepted: true,
      message: "accepted",
    });
  });

  /**
   * The one answer that looks like a yes and is not: a relay nothing could even
   * open a socket to. Counting it as accepted told a reader with no network that
   * seven relays had taken what none of them had seen.
   */
  it("reports a relay it never reached as a refusal", () => {
    const settled: PromiseSettledResult<string>[] = [
      { status: "rejected", reason: new Error("connection failure: connection failed") },
      { status: "fulfilled", value: "connection failure: Error: connection failed" },
    ];

    for (const one of settled) {
      expect(toResult(RELAY, one)).toEqual({
        relay: RELAY,
        accepted: false,
        message: NOT_REACHED,
      });
    }
  });

  it("reports a refusal in the relay's own words", () => {
    expect(
      toResult(RELAY, { status: "rejected", reason: new Error("blocked: pubkey not admitted") }),
    ).toEqual({
      relay: RELAY,
      accepted: false,
      message: "blocked: pubkey not admitted",
    });
  });

  /**
   * The behaviour the case above is written against, read from the library
   * rather than assumed. Nothing listens on the discard port, so this asks the
   * real pool a local question and fails the day nostr-tools words its answer
   * differently.
   */
  it("is how nostr-tools really answers for a relay that cannot be opened", async () => {
    const { SimplePool } =
      await vi.importActual<typeof import("nostr-tools/pool")>("nostr-tools/pool");
    const real = new SimplePool();
    const signed = await keySigner(secret).signEvent({ ...DRAFT, created_at: 1_700_000_000 });

    const [answer] = await Promise.allSettled(real.publish(["wss://127.0.0.1:9/"], signed));
    real.destroy();

    expect(answer).toBeDefined();
    expect(toResult(RELAY, answer as PromiseSettledResult<string>)).toEqual({
      relay: RELAY,
      accepted: false,
      message: NOT_REACHED,
    });
  });

  /** Read from the library too, over a socket that opens and then does as it is told. */
  it.each([
    ["goes quiet", () => {}],
    ["hangs up", (socket: { onclose?: (event: object) => void }) => socket.onclose?.({})],
  ])("is worth another try when a relay takes the event and %s", async (_, onSend) => {
    const { AbstractSimplePool } =
      await vi.importActual<typeof import("nostr-tools/pool")>("nostr-tools/pool");
    class Socket {
      readyState = 1;
      onopen?: () => void;
      onclose?: (event: object) => void;
      constructor() {
        queueMicrotask(() => this.onopen?.());
      }
      send() {
        onSend(this);
      }
      close() {}
    }
    const signed = await keySigner(secret).signEvent({ ...DRAFT, created_at: 1_700_000_000 });

    vi.useFakeTimers();
    try {
      const real = new AbstractSimplePool({
        verifyEvent: () => true,
        websocketImplementation: Socket as unknown as typeof WebSocket,
        maxWaitForConnection: 3000,
      } as unknown as ConstructorParameters<typeof AbstractSimplePool>[0]);
      const publishing = Promise.allSettled(real.publish([RELAY], signed));
      await vi.advanceTimersByTimeAsync(5000);
      const [answer] = await publishing;

      const result = toResult(RELAY, answer as PromiseSettledResult<string>);
      expect(result).toEqual({ relay: RELAY, accepted: false, message: NO_ANSWER });
      expect(transient(result)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not quote the event back for a socket that was already closed", () => {
    const reason = new Error(`Tried to send message '["EVENT",{}] on a closed connection to x.`);
    expect(toResult(RELAY, { status: "rejected", reason }).message).toBe(NOT_REACHED);
  });

  it("gives words to a relay that refuses without saying why", () => {
    for (const reason of [new Error(""), undefined, ""]) {
      expect(toResult(RELAY, { status: "rejected", reason }).message).toBe("refused");
    }
  });

  it("keeps what a relay says when it accepts with a comment", () => {
    expect(
      toResult(RELAY, { status: "fulfilled", value: "duplicate: already have this event" }),
    ).toMatchObject({ accepted: true, message: "duplicate: already have this event" });
  });
});

describe("publishTo", () => {
  it("reports every relay as it answers, and returns the lot", async () => {
    const seen: string[] = [];
    const results = await publishTo({ id: "x" }, RELAYS, (result) => seen.push(result.relay));

    expect(results.map((result) => result.relay).sort()).toEqual([...RELAYS].sort());
    expect(seen.sort()).toEqual([...RELAYS].sort());
    expect(pool.destroy).toHaveBeenCalled();
  });

  it("opens nothing when there is nowhere to send", async () => {
    expect(await publishTo({ id: "x" }, [])).toEqual([]);
    expect(pool.publish).not.toHaveBeenCalled();
  });

  it("keeps a relay's refusal beside the ones that accepted", async () => {
    pool.publish.mockImplementation(() => [
      Promise.resolve("accepted"),
      Promise.reject(new Error("blocked: pubkey not admitted")),
    ]);

    const results = await publishTo({ id: "x" }, RELAYS);
    expect(results.filter((result) => result.accepted)).toHaveLength(1);
    expect(results.find((result) => !result.accepted)?.message).toBe(
      "blocked: pubkey not admitted",
    );
  });
});

describe("publishAnonymously", () => {
  it("signs with a key made for the event, a different one each time, and never asks the session", async () => {
    const first = await publishAnonymously(DRAFT, RELAYS);
    const second = await publishAnonymously(DRAFT, Promise.resolve(RELAYS));

    expect(verifyEvent(first.event)).toBe(true);
    expect(first.event.pubkey).not.toBe(pubkey);
    expect(first.event.pubkey).not.toBe(second.event.pubkey);
    expect(session.signer).not.toHaveBeenCalled();
    expect(first.accepted).toBe(2);
  });

  it("names the app only when this browser was asked to, like every other signature", async () => {
    const tagged = { ...DRAFT, tags: [...DRAFT.tags, ["client", "Open Specs"]] };
    const quiet = await publishAnonymously(tagged, RELAYS);
    expect(quiet.event.tags.some((tag) => tag[0] === "client")).toBe(false);

    setNamesClient(true);
    const named = await publishAnonymously(tagged, RELAYS);
    expect(named.event.tags.some((tag) => tag[0] === "client")).toBe(true);
  });
});

describe("signAndPublish", () => {
  it("signs the draft and sends exactly what it signed", async () => {
    const report = await signAndPublish(DRAFT, RELAYS);

    expect(report.event.kind).toBe(1111);
    expect(report.event.pubkey).toBe(pubkey);
    expect(report.event.sig).toMatch(/^[0-9a-f]{128}$/);
    expect(report.accepted).toBe(2);
    expect(pool.publish).toHaveBeenCalledWith(RELAYS, report.event);
  });

  it("stamps the moment it was sent, unless one was chosen", async () => {
    expect((await signAndPublish(DRAFT, RELAYS)).event.created_at).toBeGreaterThan(1_700_000_000);
    expect(
      (await signAndPublish({ ...DRAFT, created_at: 1_700_000_000 }, RELAYS)).event.created_at,
    ).toBe(1_700_000_000);
  });

  /**
   * The builders name the app on everything, because the importer rewrites that
   * tag into its own name and has to find it. Whether it reaches a relay is
   * settled here instead, and the signature has to be taken over what is left.
   */
  it("signs away the app's name when nobody asked for it", async () => {
    const named = { ...DRAFT, tags: [...DRAFT.tags, ["client", "Open Specs"]] };
    const report = await signAndPublish(named, RELAYS);

    expect(report.event.tags).toEqual([["A", "30817:x:y"]]);
  });

  it("keeps the app's name, in its place, when the reader asked for it", async () => {
    setNamesClient(true);
    const tags = [...DRAFT.tags, ["client", "Open Specs"]];
    const report = await signAndPublish({ ...DRAFT, tags }, RELAYS);

    expect(report.event.tags[0]).toEqual(["A", "30817:x:y"]);
    expect(report.event.tags[1]?.slice(0, 2)).toEqual(["client", "Open Specs"]);
  });

  /** The lookup runs while its author is looking at their signer's prompt. */
  it("takes a relay set that is still being resolved", async () => {
    expect((await signAndPublish(DRAFT, Promise.resolve(RELAYS))).accepted).toBe(2);
  });

  /**
   * Somebody who cancels in their extension must leave nothing on any relay, so
   * the socket is opened after the signature and not before it.
   */
  it("opens nothing when there is nobody to sign with", async () => {
    session.signer.mockRejectedValue(new SessionMissing());

    await expect(signAndPublish(DRAFT, RELAYS)).rejects.toBeInstanceOf(SessionMissing);
    expect(pool.publish).not.toHaveBeenCalled();
  });

  it("opens nothing when the signer refuses", async () => {
    session.signer.mockResolvedValue({
      getPublicKey: async () => pubkey,
      signEvent: async () => {
        throw new Error("user rejected");
      },
    });

    await expect(signAndPublish(DRAFT, RELAYS)).rejects.toThrow("user rejected");
    expect(pool.publish).not.toHaveBeenCalled();
  });

  /**
   * What a signer switched to another account underneath looks like. Publishing
   * it would file somebody else's signature under this session's name.
   */
  it("publishes nothing when the signature came back under another key", async () => {
    session.sessionState.mockReturnValue({ pubkey: "f".repeat(64) });

    await expect(signAndPublish(DRAFT, RELAYS)).rejects.toBeInstanceOf(SessionMismatch);
    expect(pool.publish).not.toHaveBeenCalled();
  });
});

describe("NIP-42", () => {
  const REFUSAL = "auth-required: members only";
  const CHALLENGE: AuthDraft = {
    kind: 22242,
    created_at: 1_700_000_000,
    tags: [
      ["relay", RELAY],
      ["challenge", "abc"],
    ],
    content: "",
  };

  /** The relay `ensureRelay` hands back: the one socket the refusal came on. */
  let connection: { auth: ReturnType<typeof vi.fn>; publish: ReturnType<typeof vi.fn> };
  let told: NostrEvent[];

  beforeEach(() => {
    told = [];
    connection = { auth: vi.fn(), publish: vi.fn().mockResolvedValue("") };
    pool.ensureRelay.mockResolvedValue(connection);
    pool.publish.mockImplementation((relays: string[]) =>
      relays.map(() => Promise.reject(new Error(REFUSAL))),
    );
    // As nostr-tools does it: a signer that throws is logged, and `auth` never settles.
    connection.auth.mockImplementation(async (sign: (draft: AuthDraft) => Promise<NostrEvent>) => {
      let signed: NostrEvent;
      try {
        signed = await sign(CHALLENGE);
      } catch {
        return new Promise<string>(() => {});
      }
      told.push(signed);
      return "";
    });
  });

  const signWith = (key: Uint8Array) => ({
    authenticate: async () => (draft: AuthDraft) => keySigner(key).signEvent(draft),
  });

  it("leaves the refusal alone when nothing may answer for the reader", async () => {
    const [result] = await publishTo({ id: "x" }, [RELAY]);
    expect(result).toEqual({ relay: RELAY, accepted: false, message: REFUSAL });
    expect(pool.ensureRelay).not.toHaveBeenCalled();
  });

  it("answers the challenge and sends again down the same socket", async () => {
    const event = { id: "x" };
    const [result] = await publishTo(event, [RELAY], undefined, signWith(secret));

    expect(result).toMatchObject({ relay: RELAY, accepted: true });
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: 22242, pubkey, tags: CHALLENGE.tags });
    expect(verifyEvent(told[0] as NostrEvent)).toBe(true);
    expect(connection.publish).toHaveBeenCalledWith(event);
  });

  it("does not ask for another signature when the relay goes quiet after one", async () => {
    connection.publish.mockRejectedValue(new Error("publish timed out"));
    const [result] = await publishTo({ id: "x" }, [RELAY], undefined, signWith(secret));

    expect(result).toEqual({ relay: RELAY, accepted: false, message: QUIET_AFTER_AUTH });
    expect(transient(result as NonNullable<typeof result>)).toBe(false);
  });

  it("gives the signer as long as its owner takes", async () => {
    const signed = await keySigner(secret).signEvent(CHALLENGE);
    vi.useFakeTimers();
    try {
      const slow = () =>
        new Promise<NostrEvent>((resolve) => setTimeout(() => resolve(signed), 10 * 60_000));
      const publishing = publishTo({ id: "x" }, [RELAY], undefined, {
        authenticate: async () => slow,
      });
      await vi.advanceTimersByTimeAsync(10 * 60_000);

      expect(await publishing).toEqual([{ relay: RELAY, accepted: true, message: "accepted" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a trusted relay to the outbox's signer instead of waiting on it here", async () => {
    const [result] = await publishTo({ id: "x" }, [RELAY], undefined, {
      authenticate: async () => "later",
    });

    expect(result).toEqual({ relay: RELAY, accepted: false, message: REFUSAL, waitsFor: "signer" });
    expect(connection.auth).not.toHaveBeenCalled();
  });

  it("signs nothing for a relay the reader was never asked about, and says so", async () => {
    const [result] = await publishTo({ id: "x" }, [RELAY], undefined, {
      authenticate: async () => "ask",
    });

    expect(result).toEqual({ relay: RELAY, accepted: false, message: REFUSAL, waitsFor: "reader" });
    expect(connection.auth).not.toHaveBeenCalled();
  });

  it("signs nothing for a relay the reader turned down", async () => {
    const [result] = await publishTo({ id: "x" }, [RELAY], undefined, {
      authenticate: async () => null,
    });

    expect(result).toEqual({ relay: RELAY, accepted: false, message: REFUSAL });
    expect(connection.auth).not.toHaveBeenCalled();
  });

  it("does not wait on a signer that says no", async () => {
    const [result] = await publishTo({ id: "x" }, [RELAY], undefined, {
      authenticate: async () => async () => {
        throw new Error("user rejected");
      },
    });

    expect(result).toEqual({ relay: RELAY, accepted: false, message: REFUSAL });
    expect(connection.publish).not.toHaveBeenCalled();
  });

  it("reports what the relay says when the name it was given is not enough", async () => {
    connection.auth.mockRejectedValue(new Error("restricted: not a member"));
    const [result] = await publishTo({ id: "x" }, [RELAY], undefined, signWith(secret));

    expect(result).toEqual({ relay: RELAY, accepted: false, message: "restricted: not a member" });
    expect(connection.publish).not.toHaveBeenCalled();
  });

  it("leaves a lent socket open for the next event", async () => {
    // biome-ignore lint/suspicious/noExplicitAny: the mocked pool stands in for a SimplePool
    await publishTo({ id: "x" }, [RELAY], undefined, { ...signWith(secret), pool: pool as any });
    expect(pool.destroy).not.toHaveBeenCalled();
  });

  it("answers for an anonymous event with the key that signed it", async () => {
    const report = await publishAnonymously(DRAFT, [RELAY]);

    expect(report.accepted).toBe(1);
    expect(told[0]?.pubkey).toBe(report.event.pubkey);
    expect(told[0]?.pubkey).not.toBe(pubkey);
    expect(session.signer).not.toHaveBeenCalled();
  });

  it("keeps the event in the outbox for a relay waiting on the reader", async () => {
    trust.asReader.mockReturnValue(async () => "ask");
    const event = (await signAndPublish(DRAFT, [RELAY])).event;

    expect(consentState()).toMatchObject({ asking: [RELAY], signing: [] });
    expect(pendingParcels()).toEqual([
      { event, relays: [], since: expect.any(Number), waiting: [RELAY] },
    ]);
  });

  it("keeps the event in the outbox for a relay waiting on the signer", async () => {
    trust.asReader.mockReturnValue(async () => "later");
    const report = await signAndPublish(DRAFT, [RELAY]);

    expect(report.accepted).toBe(0);
    expect(consentState()).toMatchObject({ asking: [], signing: [RELAY] });
    expect(pendingParcels()).toEqual([
      { event: report.event, relays: [], since: expect.any(Number), signing: [RELAY] },
    ]);
  });

  it("hands the relay over before anybody is told the result", async () => {
    trust.asReader.mockReturnValue(async () => "ask");
    const event = await keySigner(secret).signEvent({ ...DRAFT, created_at: 1_700_000_000 });
    let asking: string[] = [];
    await publishAsReader(event, [RELAY], () => {
      asking = consentState().asking;
    });
    expect(asking).toEqual([RELAY]);
  });
});
