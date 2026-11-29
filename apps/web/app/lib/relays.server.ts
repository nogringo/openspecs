import {
  DEFAULT_RELAYS,
  RELAY_LIST_KIND,
  type RelayList,
  relaySet,
  selectRelayLists,
} from "@openspecs/nostr";
import { withDeadline } from "./cache.server";
import { PUBLIC_RELAYS } from "./relays";
import { storedEvents } from "./store.server";

/** Short enough not to be felt should the database stall. */
const DEADLINE_MS = 1000;

const NONE: RelayList = { write: [], read: [] };

/** The list this server kept, which the corpus walk reads for every author it holds. */
const relayListOf = (pubkey: string): Promise<RelayList> =>
  withDeadline(
    storedEvents({ kinds: [RELAY_LIST_KIND], authors: [pubkey] })
      .then((events) => selectRelayLists(events).get(pubkey) ?? NONE)
      .catch(() => NONE),
    NONE,
    DEADLINE_MS,
  );

/**
 * The author's own write relays come first: they are where their readers look.
 * The list is one this server already kept, so the browser is handed the
 * addresses rather than the lookup.
 */
export const rebroadcastRelays = async (pubkey: string): Promise<string[]> =>
  relaySet((await relayListOf(pubkey)).write, DEFAULT_RELAYS, PUBLIC_RELAYS);

/**
 * Both sides of the document author's NIP-65 list, resolved here rather than in
 * the browser. The package would resolve it itself and widen the subscription
 * once it had, but this server already kept the list, so handing over the
 * addresses saves each reader a round trip to an indexer and the pause before
 * the conversation widens.
 *
 * Empty is a fine answer: the discussion opens on its own relays regardless, and
 * the browser resolves the list itself when this server holds none.
 */
export const discussionRelays = async (pubkey: string): Promise<string[]> => {
  const list = await relayListOf(pubkey);
  return relaySet(list.read, list.write);
};
