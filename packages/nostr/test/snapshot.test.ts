import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { describe, expect, it } from "vitest";
import { type NostrEvent, SPEC_KIND } from "../src/event";
import { buildSnapshot, coordinateOf, parseSnapshot, SNAPSHOT_KIND } from "../src/snapshot";

const author = generateSecretKey();
const archivist = generateSecretKey();
const AUTHOR = getPublicKey(author);

const signed = (kind: number, tags: string[][] = [], content = "# Spec"): NostrEvent =>
  finalizeEvent({ kind, tags, content, created_at: 1_771_547_830 }, author);

const spec = signed(SPEC_KIND, [["d", "my-spec"]]);

const snapshotWith = (changes: Partial<Pick<NostrEvent, "content" | "tags">>): NostrEvent =>
  finalizeEvent({ ...buildSnapshot(spec), created_at: 1_771_547_900, ...changes }, archivist);

const retagged = (name: string, value: string): NostrEvent =>
  snapshotWith({
    tags: buildSnapshot(spec).tags.map((tag) => (tag[0] === name ? [name, value] : tag)),
  });

describe("coordinateOf", () => {
  it("leaves the identifier empty for a replaceable kind, and is null for a regular one", () => {
    expect(coordinateOf(spec)).toBe(`${SPEC_KIND}:${AUTHOR}:my-spec`);
    expect(coordinateOf(signed(10002))).toBe(`10002:${AUTHOR}:`);
    expect(coordinateOf(signed(1))).toBeNull();
  });
});

describe("buildSnapshot", () => {
  it("carries the event whole, under the four tags the spec lists", () => {
    const draft = buildSnapshot(spec);
    expect(draft.kind).toBe(SNAPSHOT_KIND);
    expect(draft.tags).toEqual([
      ["e", spec.id],
      ["k", String(SPEC_KIND)],
      ["p", AUTHOR],
      ["a", `${SPEC_KIND}:${AUTHOR}:my-spec`],
    ]);
    expect(Object.keys(JSON.parse(draft.content))).toEqual([
      "id",
      "pubkey",
      "created_at",
      "kind",
      "tags",
      "content",
      "sig",
    ]);
  });

  it("refuses a kind relays keep anyway", () => {
    expect(() => buildSnapshot(signed(1))).toThrow(/kind 1$/);
  });
});

describe("parseSnapshot", () => {
  it("hands back the version a sound snapshot preserves", () => {
    expect(parseSnapshot(snapshotWith({}))).toMatchObject({
      event: { id: spec.id, sig: spec.sig },
      coordinate: `${SPEC_KIND}:${AUTHOR}:my-spec`,
    });
  });

  it("discards one whose tags disagree with what it carries", () => {
    expect(parseSnapshot(retagged("e", "0".repeat(64)))).toBeNull();
    expect(parseSnapshot(retagged("k", "30818"))).toBeNull();
    expect(parseSnapshot(retagged("p", getPublicKey(archivist)))).toBeNull();
    expect(parseSnapshot(retagged("a", `${SPEC_KIND}:${AUTHOR}:other`))).toBeNull();
  });

  it("discards one carrying no event, or one its author did not sign", () => {
    expect(parseSnapshot(snapshotWith({ content: "not json" }))).toBeNull();
    expect(parseSnapshot(snapshotWith({ content: "{}" }))).toBeNull();
    const { id, pubkey, created_at, kind, tags, sig } = spec;
    const forged = JSON.stringify({ id, pubkey, created_at, kind, tags, content: "forged", sig });
    expect(parseSnapshot(snapshotWith({ content: forged }))).toBeNull();
  });
});
