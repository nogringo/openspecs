import { fetchProfiles, PROFILE_KIND, type Profile, selectProfiles } from "@openspecs/nostr";
import { freshOrKept } from "./cache.server";
import { type Author, type Authors, toAuthor } from "./profile";
import { storedEvents } from "./store.server";

const DEADLINE_MS = 1000;

const storedProfiles = async (pubkeys: string[]): Promise<Map<string, Profile>> =>
  selectProfiles(await storedEvents({ kinds: [PROFILE_KIND], authors: [...new Set(pubkeys)] }));

/** Per key, the profile written last, whichever side read it. */
const newestOf = (...found: Map<string, Profile>[]): Map<string, Profile> => {
  const newest = new Map<string, Profile>();
  for (const profiles of found) {
    for (const [pubkey, profile] of profiles) {
      const current = newest.get(pubkey);
      if (current === undefined || profile.updatedAt > current.updatedAt) {
        newest.set(pubkey, profile);
      }
    }
  }
  return newest;
};

/**
 * A profile is the one thing on the page the document does not carry, so it is
 * also the one thing a reader can be served without. `fetchProfiles` holds its
 * own cache, and the request that outran this deadline still fills it. Until
 * then the database answers with the profiles it kept, and a profile the
 * indexers no longer hold is still drawn from it.
 *
 * A listing asks for every author at once: one filter, one round trip, however
 * many rows are on the page.
 */
export const loadAuthors = async (pubkeys: string[]): Promise<Authors> => {
  const kept = storedProfiles(pubkeys);
  const live = fetchProfiles(pubkeys).catch(() => new Map<string, Profile>());
  const profiles = await freshOrKept(
    Promise.all([live, kept]).then((found) => newestOf(...found)),
    kept,
    new Map(),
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
