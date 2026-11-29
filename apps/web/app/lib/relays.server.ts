import {
  DEFAULT_RELAYS,
  fetchRelayList,
  RELAY_LIST_KIND,
  type RelayList,
  relaySet,
  selectRelayLists,
} from "@openspecs/nostr";
import { freshOrKept } from "./cache.server";
import { PUBLIC_RELAYS } from "./relays";
import { storedEvents } from "./store.server";

/** Long enough for a lookup that is usually already cached, short enough not to be felt. */
const DEADLINE_MS = 1000;

const NONE: RelayList = { write: [], read: [] };

const isEmpty = (list: RelayList): boolean => list.write.length === 0 && list.read.length === 0;

const storedRelayList = async (pubkey: string): Promise<RelayList> =>
  selectRelayLists(await storedEvents({ kinds: [RELAY_LIST_KIND], authors: [pubkey] })).get(
    pubkey,
  ) ?? NONE;

/**
 * The list the indexers hold, or the one this server read before when they hold
 * none or take too long. A list replaces the one before it whole, so the two
 * are never merged: what this server kept is the indexers' own answer, older.
 */
const relayListOf = (pubkey: string): Promise<RelayList> => {
  const kept = storedRelayList(pubkey);
  const live = fetchRelayList(pubkey).catch(() => NONE);
  return freshOrKept(
    Promise.all([live, kept]).then(([found, held]) => (isEmpty(found) ? held : found)),
    kept,
    NONE,
    DEADLINE_MS,
  );
};

/**
 * The author's own write relays come first: they are where their readers look.
 * The list is resolved on the server, where it is already cached, so the browser
 * is handed the addresses rather than the lookup.
 */
export const rebroadcastRelays = async (pubkey: string): Promise<string[]> =>
  relaySet((await relayListOf(pubkey)).write, DEFAULT_RELAYS, PUBLIC_RELAYS);

/**
 * Both sides of the document author's NIP-65 list, resolved here rather than in
 * the browser. The package would resolve it itself and widen the subscription
 * once it had, but this server holds the same lookup cached across every request
 * and every reader, so handing over the addresses saves each of them a round
 * trip to an indexer and the pause before the conversation widens.
 *
 * Empty is a fine answer: the discussion opens on its own relays regardless, and
 * the browser resolves the list itself if this deadline passed first.
 */
export const discussionRelays = async (pubkey: string): Promise<string[]> => {
  const list = await relayListOf(pubkey);
  return relaySet(list.read, list.write);
};
