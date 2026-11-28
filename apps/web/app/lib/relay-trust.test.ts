import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetchRelayListEvent: vi.fn() }));
vi.mock("@openspecs/nostr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openspecs/nostr")>()),
  fetchRelayListEvent: mocks.fetchRelayListEvent,
}));

const session = vi.hoisted(() => ({ signer: vi.fn(), sessionState: vi.fn() }));
vi.mock("./session", () => session);

import type { SignAuth } from "./publish";
import {
  ANSWERS_VERSION,
  answersOf,
  answersState,
  asReader,
  clearAnswers,
  forgetAnswer,
  parseAnswers,
  rememberAnswer,
  sessionAuth,
  trustOf,
} from "./relay-trust";
import { SessionMismatch } from "./signer";
import { keySigner } from "./signer-key";

const KEY = "openspecs:relay-auth";
const ME = "a".repeat(64);
const MINE = "wss://mine.example/";
const OTHER = "wss://other.example/";

const fakeStorage = (): Storage => {
  const held = new Map<string, string>();
  return {
    getItem: (key: string) => held.get(key) ?? null,
    setItem: (key: string, value: string) => held.set(key, value),
    removeItem: (key: string) => held.delete(key),
  } as unknown as Storage;
};

const relayList = (...urls: string[]) => ({
  id: "1".repeat(64),
  pubkey: ME,
  created_at: 1_700_000_000,
  kind: 10002,
  tags: urls.map((url) => ["r", url]),
  content: "",
  sig: "2".repeat(128),
});

const AUTH = {
  kind: 22242,
  created_at: 1_700_000_000,
  tags: [
    ["relay", OTHER],
    ["challenge", "abc"],
  ],
  content: "",
};

beforeEach(() => {
  vi.stubGlobal("localStorage", fakeStorage());
  clearAnswers();
  mocks.fetchRelayListEvent.mockReset();
  mocks.fetchRelayListEvent.mockResolvedValue(relayList(MINE));
  session.signer.mockReset();
  session.sessionState.mockReset();
  session.sessionState.mockReturnValue({ pubkey: ME });
});

afterEach(() => vi.unstubAllGlobals());

describe("parseAnswers", () => {
  it("keeps what reads as a key, a relay and a yes or no, and nothing else", () => {
    expect(
      parseAnswers({
        v: ANSWERS_VERSION,
        keys: {
          [ME]: { "wss://Other.example/": true, "https://not.a.relay": false, [MINE]: "yes" },
          "not-a-key": { [OTHER]: true },
        },
      }),
    ).toEqual({ [ME]: { [OTHER]: true } });
  });

  it("reads nothing from another version", () => {
    expect(parseAnswers({ v: ANSWERS_VERSION + 1, keys: { [ME]: { [OTHER]: true } } })).toEqual({});
  });
});

describe("answers", () => {
  it("are kept per key and per relay, and survive the page", () => {
    rememberAnswer(ME, OTHER, false);
    rememberAnswer(ME, MINE, true);

    expect(answersOf(answersState(), ME)).toEqual([
      { relay: MINE, trusted: true },
      { relay: OTHER, trusted: false },
    ]);
    expect(answersOf(answersState(), "b".repeat(64))).toEqual([]);
    expect(JSON.parse(localStorage.getItem(KEY) ?? "null")).toEqual({
      v: ANSWERS_VERSION,
      keys: { [ME]: { [OTHER]: false, [MINE]: true } },
    });
  });

  it("forgets one, and nothing is left behind once the last goes", () => {
    rememberAnswer(ME, OTHER, true);
    forgetAnswer(ME, OTHER);

    expect(answersOf(answersState(), ME)).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});

describe("trustOf", () => {
  it("trusts a relay on the reader's own list, however it is spelled", async () => {
    expect(await trustOf(ME, "wss://Mine.example/")).toBe(true);
  });

  it("trusts a relay named past the four this client reads from a list", async () => {
    mocks.fetchRelayListEvent.mockResolvedValue(
      relayList("wss://1.example", "wss://2.example", "wss://3.example", "wss://4.example", OTHER),
    );
    expect(await trustOf(ME, OTHER)).toBe(true);
  });

  it("knows nothing about any other relay until the reader says", async () => {
    expect(await trustOf(ME, OTHER)).toBeUndefined();
  });

  it("takes what the reader said over their list", async () => {
    rememberAnswer(ME, MINE, false);
    rememberAnswer(ME, OTHER, true);
    expect(await trustOf(ME, MINE)).toBe(false);
    expect(await trustOf(ME, OTHER)).toBe(true);
  });

  it("knows nothing when the list cannot be read", async () => {
    mocks.fetchRelayListEvent.mockRejectedValue(new Error("offline"));
    expect(await trustOf(ME, MINE)).toBeUndefined();
  });
});

describe("asReader", () => {
  it("has no name to give with nobody signed in", () => {
    session.sessionState.mockReturnValue({ pubkey: null });
    expect(asReader()).toBeUndefined();
  });

  it("asks about a relay nobody knows, and signs nothing", async () => {
    expect(await asReader()?.(OTHER)).toBe("ask");
    expect(session.signer).not.toHaveBeenCalled();
  });

  it("stays unnamed for a relay the reader turned down", async () => {
    rememberAnswer(ME, OTHER, false);
    expect(await asReader()?.(OTHER)).toBeNull();
  });

  it("leaves a trusted relay to the outbox's signer, and signs nothing here", async () => {
    expect(await asReader()?.(MINE)).toBe("later");
    expect(session.signer).not.toHaveBeenCalled();
  });
});

describe("sessionAuth", () => {
  it("has no name to give with nobody signed in", () => {
    session.sessionState.mockReturnValue({ pubkey: null });
    expect(sessionAuth()).toBeUndefined();
  });

  it("signs the challenge with the session", async () => {
    const secret = generateSecretKey();
    session.sessionState.mockReturnValue({ pubkey: getPublicKey(secret) });
    session.signer.mockResolvedValue(keySigner(secret));

    const sign = (await sessionAuth()?.(OTHER)) as SignAuth;
    expect(await sign(AUTH)).toMatchObject({ kind: 22242, pubkey: getPublicKey(secret) });
  });

  it("refuses a challenge signed under another key than the session's", async () => {
    session.signer.mockResolvedValue(keySigner(generateSecretKey()));

    const sign = (await sessionAuth()?.(OTHER)) as SignAuth;
    await expect(sign(AUTH)).rejects.toBeInstanceOf(SessionMismatch);
  });
});
