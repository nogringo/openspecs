import {
  IMPORT_KEYS,
  parseSpecAddress,
  type Spec,
  specPath,
  toCoordinate,
  toNpub,
  withoutFencedCode,
} from "@openspecs/nostr";
import { createLoadCache } from "./cache.server";
import { isCopyOf } from "./copies";
import { corpus, REFRESH_MS } from "./corpus.server";
import { authorName } from "./profile";
import { loadAuthors } from "./profile.server";
import { relativeHrefFor } from "./relative-href";

/** A document that cites this one, reduced to what its row draws. */
export type Citation = {
  pubkey: string;
  identifier: string;
  title: string;
  /** What its author goes by, or the short form of their key. */
  by: string;
  revisedAt: number;
};

type Mentions = {
  coordinates: Set<string>;
  /** The identifiers the importer gives numbered documents: `nip-44`, `bud-01`. */
  numbered: Set<string>;
  links: { target: string; text: string }[];
};

const NADDR = /\bnaddr1[023456789acdefghjklmnpqrstuvwxyz]+/gi;

/** A number with a letter in it needs the hyphen, or "this NIP be merged" would cite NIP-BE. */
const NUMBERED = /\b(nip|bud|nut)(?:-([0-9a-f]{2})|\s?(\d{2}))\b/gi;

const LINK = /\[([^\]]*)\]\(\s*<?([^)\s>]+)/g;
const LINK_DEFINITION = /^ {0,3}\[([^\]]+)\]:\s*<?([^\s>]+)/gm;

/**
 * By name as well as by link: most authors write NIP-44 and link nothing. Code
 * blocks are left out, since an example names documents it does not lean on.
 */
const mentionsIn = (spec: Spec): Mentions => {
  const text = withoutFencedCode(spec.content.replace(/\r\n?/g, "\n").split("\n")).join("\n");
  const addresses = [
    ...spec.event.tags.filter((tag) => tag[0] === "a").map((tag) => tag[1] ?? ""),
    ...[...text.matchAll(NADDR)].map(([naddr]) => naddr),
  ];
  return {
    coordinates: new Set(
      addresses
        .map(parseSpecAddress)
        .filter((pointer) => pointer !== null)
        .map(toCoordinate),
    ),
    numbered: new Set(
      [...text.matchAll(NUMBERED)].map(([, series, hyphenated, spaced]) =>
        `${series}-${hyphenated ?? spaced}`.toLowerCase(),
      ),
    ),
    links: [...text.matchAll(LINK), ...text.matchAll(LINK_DEFINITION)].map(
      ([, label = "", target = ""]) => ({ target, text: label }),
    ),
  };
};

/** A revision never changes, so it is read once however often the index is rebuilt. */
const read = new WeakMap<Spec, Mentions>();

const mentionsOf = (spec: Spec): Mentions => {
  const known = read.get(spec);
  if (known !== undefined) return known;
  const mentions = mentionsIn(spec);
  read.set(spec, mentions);
  return mentions;
};

/** Who cites each document, by coordinate, newest revision first. */
export const indexCitations = (known: Spec[]): Map<string, Spec[]> => {
  const numbered = new Map<string, string>();
  const byPath = new Map<string, string>();
  for (const spec of known) {
    byPath.set(specPath(spec), toCoordinate(spec));
    if (IMPORT_KEYS.includes(spec.pubkey)) numbered.set(spec.identifier, toCoordinate(spec));
  }

  const placers = new Map<string, ReturnType<typeof relativeHrefFor>>();
  const placerOf = (author: string) => {
    const place = placers.get(author) ?? relativeHrefFor(author, known);
    placers.set(author, place);
    return place;
  };

  const index = new Map<string, Spec[]>();
  const written = known.filter((spec) => !spec.isStub).sort((a, b) => b.createdAt - a.createdAt);
  for (const spec of written) {
    const { coordinates, numbered: names, links } = mentionsOf(spec);
    const cited = new Set([
      ...coordinates,
      ...[...names].map((name) => numbered.get(name)),
      ...links.map(({ target, text }) => {
        const path = placerOf(spec.pubkey)(target, text);
        return path === null ? undefined : byPath.get(path.replace(/#.*/, ""));
      }),
    ]);
    for (const coordinate of cited) {
      if (coordinate === undefined || coordinate === toCoordinate(spec)) continue;
      const citing = index.get(coordinate);
      if (citing === undefined) index.set(coordinate, [spec]);
      else citing.push(spec);
    }
  }
  return index;
};

const cache = createLoadCache<Map<string, Spec[]>>({ max: 1, ttlMs: REFRESH_MS });

/**
 * The documents that cite this one. Its copies are left out: they have a list of
 * their own on the same page. Empty while the corpus has not been read.
 */
export const loadCitations = async (shown: {
  pubkey: string;
  identifier: string;
}): Promise<Citation[]> => {
  const known = corpus.specs();
  if (known === undefined) return [];

  const index = await cache.get("corpus", async () => indexCitations(known));
  const citing = (index.get(toCoordinate(shown)) ?? []).filter((spec) => !isCopyOf(spec, shown));
  if (citing.length === 0) return [];

  const authors = await loadAuthors(citing.map((spec) => spec.pubkey));
  return citing.map((spec) => ({
    pubkey: spec.pubkey,
    identifier: spec.identifier,
    title: spec.title,
    by: authorName(authors[spec.pubkey] ?? null, toNpub(spec.pubkey)),
    revisedAt: spec.createdAt,
  }));
};
