import { PROFILE_KIND, type Profile, selectProfiles } from "@openspecs/nostr";
import { withDeadline } from "./cache.server";
import { type Author, type Authors, toAuthor } from "./profile";
import { storedEvents } from "./store.server";

/** Short enough not to be felt should the database stall. */
const DEADLINE_MS = 1000;

const storedProfiles = async (pubkeys: string[]): Promise<Map<string, Profile>> =>
  selectProfiles(await storedEvents({ kinds: [PROFILE_KIND], authors: [...new Set(pubkeys)] }));

/**
 * The profiles this server kept. The corpus walk reads them for everyone who
 * writes, the conversation sweep for everyone who comments, and a key neither
 * of them read is drawn as itself.
 *
 * A listing asks for every author at once: one query, however many rows are on
 * the page.
 */
export const loadAuthors = async (pubkeys: string[]): Promise<Authors> => {
  const profiles = await withDeadline(
    storedProfiles(pubkeys).catch(() => new Map<string, Profile>()),
    new Map<string, Profile>(),
    DEADLINE_MS,
  );

  const authors: Authors = {};
  for (const [pubkey, profile] of profiles) {
    const author = toAuthor(profile);
    if (author !== null) authors[pubkey] = author;
  }
  return authors;
};

export const loadAuthor = async (pubkey: string): Promise<Author | null> =>
  (await loadAuthors([pubkey]))[pubkey] ?? null;
