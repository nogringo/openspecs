import { afterEach, describe, expect, it, vi } from "vitest";

const held = vi.hoisted(() => ({ specs: undefined as unknown[] | undefined }));

vi.mock("./corpus.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./corpus.server")>()),
  corpus: { specs: () => held.specs },
}));

vi.mock("./profile.server", () => ({ loadAuthors: async () => ({}) }));

import {
  IMPORT_KEYS,
  parseSpec,
  SPEC_KIND,
  type Spec,
  toCoordinate,
  toNaddr,
} from "@openspecs/nostr";
import { indexCitations, loadCitations } from "./citations.server";
import { NIPS_PUBKEY } from "./relative-href";

const ALICE = "a".repeat(64);
const BOB = "b".repeat(64);
const FILLER = "Long enough to be read as a document rather than a placeholder. ";

let made = 0;
const specOf = (
  pubkey: string,
  identifier: string,
  content = "",
  { tags = [], createdAt = 1 }: { tags?: string[][]; createdAt?: number } = {},
): Spec => {
  made += 1;
  const spec = parseSpec({
    id: made.toString(16).padStart(64, "0"),
    pubkey,
    created_at: createdAt,
    kind: SPEC_KIND,
    tags: [["d", identifier], ["title", identifier], ...tags],
    content: FILLER + content,
    sig: "c".repeat(128),
  });
  if (spec === null) throw new Error("the fixture does not parse as a document");
  return spec;
};

const citing = (target: Spec, ...others: Spec[]): string[] =>
  (indexCitations([target, ...others]).get(toCoordinate(target)) ?? []).map(
    (spec) => spec.identifier,
  );

const nip44 = specOf(NIPS_PUBKEY, "nip-44");
const nipBe = specOf(NIPS_PUBKEY, "nip-be");

describe("indexCitations", () => {
  it.each([
    "Encrypted with NIP-44.",
    "see nip44",
    "as NIP 44 says",
    "[NIP-44](44.md)",
    "NIP-44-encrypted",
  ])("reads a numbered document named in the text: %s", (text) => {
    expect(citing(nip44, specOf(ALICE, "mail", text))).toEqual(["mail"]);
  });

  it("does not read a number into ordinary words", () => {
    expect(citing(nipBe, specOf(ALICE, "mail", "Should this NIP be merged?"))).toEqual([]);
    expect(citing(nipBe, specOf(ALICE, "mail", "Over NIP-BE."))).toEqual(["mail"]);
  });

  it("reads BUDs and NUTs as it reads NIPs", () => {
    const bud = specOf(IMPORT_KEYS[1] ?? "", "bud-02");
    expect(citing(bud, nip44, specOf(ALICE, "files", "Uploads follow BUD-02."))).toEqual(["files"]);
  });

  it("gives a number to the imported document, not to another key's copy of it", () => {
    const copy = specOf(BOB, "nip-44");
    expect(citing(copy, nip44, specOf(ALICE, "mail", "NIP-44"))).toEqual([]);
  });

  it("reads an naddr, an a tag and a link to a sibling file", () => {
    const target = specOf(ALICE, "trust");
    expect(
      citing(
        target,
        specOf(BOB, "by-naddr", `See nostr:${toNaddr(target)}.`),
        specOf(BOB, "by-tag", "", { tags: [["a", toCoordinate(target), "", "requires"]] }),
        specOf(ALICE, "by-file", "See [the base](./TRUST.md#scores)."),
        specOf(BOB, "not-a-sibling", "See [the base](./TRUST.md)."),
      ),
    ).toEqual(["by-naddr", "by-tag", "by-file"]);
  });

  it("leaves out code blocks, placeholders and a document naming itself", () => {
    const stub = parseSpec({ ...specOf(ALICE, "stub").event, content: "NIP-44" });
    if (stub === null) throw new Error("the fixture does not parse as a document");
    expect(
      citing(
        specOf(NIPS_PUBKEY, "nip-44", "NIP-44 itself"),
        specOf(ALICE, "example", "\n\n```js\nnip44.encrypt()\n```\n"),
        stub,
      ),
    ).toEqual([]);
  });

  it("lists a document once, newest revision first", () => {
    expect(
      citing(
        nip44,
        specOf(ALICE, "older", "NIP-44, then NIP-44 again", { createdAt: 10 }),
        specOf(BOB, "newer", "NIP-44", { createdAt: 20 }),
      ),
    ).toEqual(["newer", "older"]);
  });
});

describe("loadCitations", () => {
  afterEach(() => {
    held.specs = undefined;
  });

  it("is empty while the corpus has not been read", async () => {
    await expect(loadCitations(nip44)).resolves.toEqual([]);
  });

  it("leaves the copies of a document to their own list", async () => {
    held.specs = [
      nip44,
      specOf(BOB, "nip-44", "NIP-44, as I would write it"),
      specOf(BOB, "renamed", "NIP-44", { tags: [["a", toCoordinate(nip44), "", "fork"]] }),
      specOf(ALICE, "mail", "NIP-44"),
    ];
    const found = await loadCitations(nip44);
    expect(found.map((citation) => citation.identifier)).toEqual(["mail"]);
    expect(found[0]?.by).toMatch(/^npub1/);
  });
});
