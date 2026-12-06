import { afterEach, describe, expect, it, vi } from "vitest";

const kept = vi.hoisted(() => ({ revisions: [] as unknown[], events: [] as unknown[] }));

vi.mock("./store.server", async (importOriginal) => {
  type Event = import("@openspecs/nostr").NostrEvent;
  return {
    ...(await importOriginal<typeof import("./store.server")>()),
    storedRevisions: async () => kept.revisions,
    storedEvents: async ({ kinds }: { kinds: number[] }) =>
      (kept.events as Event[]).filter((event) => kinds.includes(event.kind)),
  };
});

import {
  buildSnapshot,
  DELETION_KIND,
  type EventDraft,
  type NostrEvent,
  parseSpec,
  SPEC_KIND,
  type Spec,
} from "@openspecs/nostr";
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { countChanges, earlierVersions } from "./history.server";

const author = generateSecretKey();
const archivist = generateSecretKey();
const COORDINATE = `${SPEC_KIND}:${getPublicKey(author)}:doc`;
const BODY = "A paragraph long enough to be read as a document of its own.";

const sign = (draft: EventDraft, created_at: number, key = author): NostrEvent => {
  const { id, pubkey, kind, tags, content, sig } = finalizeEvent({ ...draft, created_at }, key);
  return { id, pubkey, created_at, kind, tags, content, sig };
};

const version = (at: number, content = `${BODY} Version ${at}.`): NostrEvent =>
  sign({ kind: SPEC_KIND, tags: [["d", "doc"]], content }, at);

const snapshot = (event: NostrEvent): NostrEvent => sign(buildSnapshot(event), 1000, archivist);

const datesOf = (specs: Spec[]) => specs.map((spec) => spec.createdAt);

afterEach(() => {
  kept.revisions = [];
  kept.events = [];
});

describe("earlierVersions", () => {
  it("joins what relays served to what snapshots preserve, newest first and once each", async () => {
    const [first, second, third, current] = [version(1), version(2), version(3), version(4)];
    kept.revisions = [current, second];
    kept.events = [first, first, second, third, current].map(snapshot);

    expect(datesOf(await earlierVersions(current))).toEqual([3, 2, 1]);
  });

  it("ignores a snapshot whose text was tampered with", async () => {
    const forged = { ...version(1), content: `${BODY} Something its author never wrote.` };
    kept.events = [snapshot(forged)];

    expect(await earlierVersions(version(2))).toEqual([]);
  });

  it("honours a deletion request the snapshot outlived", async () => {
    const [first, second, third] = [version(1), version(2), version(5)];
    kept.events = [
      ...[first, second, third].map(snapshot),
      sign({ kind: DELETION_KIND, tags: [["a", COORDINATE]], content: "" }, 2),
      sign({ kind: DELETION_KIND, tags: [["e", third.id]], content: "" }, 6),
    ];

    expect(await earlierVersions(version(7))).toEqual([]);
  });

  it("ignores a deletion request signed by somebody else", async () => {
    const first = version(1);
    kept.events = [
      snapshot(first),
      sign({ kind: DELETION_KIND, tags: [["e", first.id]], content: "" }, 2, archivist),
    ];

    expect(datesOf(await earlierVersions(version(3)))).toEqual([1]);
  });

  it("gives no history to a document its author blanked or overwrote", async () => {
    kept.revisions = [version(1)];

    expect(await earlierVersions(version(2, ""))).toEqual([]);
    expect(await earlierVersions(version(2, "(removed)"))).toEqual([]);
  });

  it("leaves out blank versions, and one newer than the corpus has read", async () => {
    kept.revisions = [version(1), version(2, ""), version(9)];

    expect(datesOf(await earlierVersions(version(3)))).toEqual([1]);
  });
});

describe("countChanges", () => {
  it("counts what each version changed in the one before it", async () => {
    const versions = [version(3, `${BODY}\n\nOne more.`), version(2, BODY), version(1, BODY)].map(
      (event) => parseSpec(event) as Spec,
    );

    expect(await countChanges(versions)).toEqual([1, 0, null]);
  });
});
