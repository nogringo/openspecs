import { type Spec, specPath } from "@openspecs/nostr";

/** The key apps/importer publishes nostr-protocol/nips under (manifests/nips.json). */
export const NIPS_PUBKEY = "2b39b4ffe62933df970e19366c22c1e092f953f83fcfed754e0f04d5a3b459f9";

/** A file beside the document, `./` or not: no other directory says where it is. */
const SIBLING = /^(?:\.\/)?([^/?#]+)\.md(#.*)?$/i;

const NIP_FILE = /^[0-9a-f]{2}$/i;

const NIP_NAMED = /\bNIP[- ]?([0-9a-f]{2})\b/i;

/**
 * Where a relative link in one author's document leads on this site. A sibling
 * file is the author's own document of that name, as it would be in their
 * repository. Failing that, `11.md` is NIP-11 only when the link's text says
 * so, since BUDs and NUTs number their files the same way. Anything the corpus
 * does not hold is left unplaced, rather than pointed at a 404.
 */
export const relativeHrefFor = (author: string, held: Pick<Spec, "pubkey" | "identifier">[]) => {
  const exact = new Set<string>();
  const folded = new Map<string, string>();
  const nips = new Set<string>();
  for (const spec of held) {
    if (spec.pubkey === author) {
      exact.add(spec.identifier);
      folded.set(spec.identifier.toLowerCase(), spec.identifier);
    }
    if (spec.pubkey === NIPS_PUBKEY) nips.add(spec.identifier);
  }

  return (target: string, text: string): string | null => {
    const [, name, fragment = ""] = SIBLING.exec(target) ?? [];
    if (name === undefined) return null;

    // Case folded: a repository names `NIP-TRUST.md` what its author tags `nip-trust`.
    const sibling = exact.has(name) ? name : folded.get(name.toLowerCase());
    if (sibling !== undefined) return specPath({ pubkey: author, identifier: sibling }) + fragment;

    const nip = `nip-${name.toLowerCase()}`;
    const named = NIP_NAMED.exec(text)?.[1]?.toLowerCase();
    if (NIP_FILE.test(name) && named === name.toLowerCase() && nips.has(nip)) {
      return specPath({ pubkey: NIPS_PUBKEY, identifier: nip }) + fragment;
    }
    return null;
  };
};
