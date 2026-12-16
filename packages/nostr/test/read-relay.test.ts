import { createServer, type Server } from "node:net";
import { createMockRelay, type MockRelay } from "nostr-mock-relay";
import { finalizeEvent, generateSecretKey } from "nostr-tools/pure";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { avoidRelays, closeRelayPool, queryRelays, readRelay } from "../src/pool";

const key = generateSecretKey();
const notes = Array.from({ length: 12 }, (_, index) =>
  finalizeEvent({ kind: 1, tags: [], content: `${index}`, created_at: 1_700_000_000 + index }, key),
);

let full: MockRelay;
let empty: MockRelay;
/** Takes the connection and never says a word. */
let silent: Server;

beforeAll(async () => {
  full = createMockRelay();
  empty = createMockRelay();
  await Promise.all([full.start(), empty.start()]);
  full.seed(notes);
  silent = createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  closeRelayPool();
  silent.close();
  await Promise.all([full.stop(), empty.stop()]);
});

describe("readRelay", () => {
  it("reads past the page a relay stops at", async () => {
    const events = await readRelay(full.url ?? "", { kinds: [1] }, { pageSize: 5 });
    expect(events?.map((event) => event.id).sort()).toEqual(notes.map((note) => note.id).sort());
  });

  it("tells a relay that holds nothing from one that is not there", async () => {
    expect(await readRelay(empty.url ?? "", { kinds: [1] })).toEqual([]);
    expect(await readRelay("ws://127.0.0.1:9", { kinds: [1] })).toBeNull();
  });

  it("gives up on a relay that never answers", async () => {
    const address = silent.address();
    const port = typeof address === "object" ? address?.port : undefined;
    expect(
      await readRelay(`ws://127.0.0.1:${port}`, { kinds: [1] }, { timeoutMs: 200 }),
    ).toBeNull();
  });
});

describe("avoidRelays", () => {
  afterAll(() => avoidRelays([]));

  it("never dials a relay this process answers as", async () => {
    avoidRelays([full.url ?? ""]);

    expect(await readRelay(full.url ?? "", { kinds: [1] })).toBeNull();
    expect(await queryRelays([full.url ?? ""], { kinds: [1] }, { timeoutMs: 500 })).toEqual([]);
    expect(await readRelay(empty.url ?? "", { kinds: [1] })).toEqual([]);
  });
});
