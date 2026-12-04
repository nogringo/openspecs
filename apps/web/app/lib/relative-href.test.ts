import { specPath } from "@openspecs/nostr";
import { describe, expect, it } from "vitest";
import { NIPS_PUBKEY, relativeHrefFor } from "./relative-href";

const AUTHOR = "1336a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";
const OTHER = "2446a17e161d0e8af2b68ee95ad2a479fc38bef96a17d6127ea02a40d28dd97e";

const held = [
  { pubkey: AUTHOR, identifier: "nip-evidence" },
  { pubkey: AUTHOR, identifier: "nostr-mail-labels" },
  { pubkey: OTHER, identifier: "nip-trust" },
  { pubkey: NIPS_PUBKEY, identifier: "nip-11" },
  { pubkey: NIPS_PUBKEY, identifier: "nip-b7" },
];

const place = relativeHrefFor(AUTHOR, held);

describe("relativeHrefFor", () => {
  it("places a sibling file on the author's own document of that name", () => {
    expect(place("./NIP-EVIDENCE.md", "NIP-EVIDENCE")).toBe(
      specPath({ pubkey: AUTHOR, identifier: "nip-evidence" }),
    );
    expect(place("nostr-mail-labels.md#labels", "Labels")).toBe(
      `${specPath({ pubkey: AUTHOR, identifier: "nostr-mail-labels" })}#labels`,
    );
  });

  it("never reaches for another author's document", () => {
    expect(place("NIP-TRUST.md", "NIP-TRUST")).toBeNull();
  });

  it("places a numbered file on the NIP its text names", () => {
    expect(place("11.md#limitations", "NIP-11")).toBe(
      `${specPath({ pubkey: NIPS_PUBKEY, identifier: "nip-11" })}#limitations`,
    );
    expect(place("./B7.md", "nip b7")).toBe(
      specPath({ pubkey: NIPS_PUBKEY, identifier: "nip-b7" }),
    );
  });

  it("leaves a numbered file alone when its text names something else", () => {
    expect(place("./11.md", "BUD-11")).toBeNull();
    expect(place("11.md", "relay information")).toBeNull();
    expect(place("11.md", "NIP-12")).toBeNull();
  });

  it("leaves a NIP the corpus does not hold, and a path in another directory", () => {
    expect(place("9B.md", "NIP-9B")).toBeNull();
    expect(place("public/spec/nip-evidence.md", "spec")).toBeNull();
    expect(place("../nip-evidence.md", "spec")).toBeNull();
    expect(place("image.png", "a picture")).toBeNull();
  });
});
