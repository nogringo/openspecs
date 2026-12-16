import {
  BLOSSOM_SERVER_KIND,
  COMMENT_KIND,
  DELETION_KIND,
  MUTE_LIST_KIND,
  type NostrEvent,
  PROFILE_KIND,
  REACTION_KIND,
  RELAY_LIST_KIND,
  REPORT_KIND,
  SNAPSHOT_KIND,
  SPEC_KIND,
  ZAP_RECEIPT_KIND,
} from "@openspecs/nostr";
import type { Db } from "./db.server";
import { holdsAny, holdsAnyBy } from "./store.server";

/**
 * Who somebody is and where they read: taken from any key, since a new one has
 * nothing else yet, and cleaned up when the key never writes anything else.
 */
export const IDENTITY_KINDS = [PROFILE_KIND, RELAY_LIST_KIND, MUTE_LIST_KIND, BLOSSOM_SERVER_KIND];

const FROM_ANYONE = new Set(IDENTITY_KINDS);

/** Taken when they refer to something held here. */
const ATTACHED = new Set([
  COMMENT_KIND,
  REACTION_KIND,
  ZAP_RECEIPT_KIND,
  REPORT_KIND,
  SNAPSHOT_KIND,
  DELETION_KIND,
]);

const HEX_64 = /^[0-9a-f]{64}$/;

/** The events and addresses an event points at: NIP-01's `e` and `a`, NIP-22's roots, NIP-18's `q`. */
export const referencesOf = (event: NostrEvent): { ids: string[]; coordinates: string[] } => {
  const ids = new Set<string>();
  const coordinates = new Set<string>();
  for (const [name, value] of event.tags) {
    if (value === undefined) continue;
    if ((name === "e" || name === "E" || name === "q") && HEX_64.test(value)) ids.add(value);
    if ((name === "a" || name === "A" || name === "q") && value.includes(":")) {
      coordinates.add(value);
    }
  }
  return { ids: [...ids], coordinates: [...coordinates] };
};

/**
 * Why this relay refuses an event, as the message of an `OK`, or null when it
 * takes it: a document, what refers to one, and who somebody is.
 */
export const refusal = async (db: Db, event: NostrEvent): Promise<string | null> => {
  if (event.kind === SPEC_KIND || FROM_ANYONE.has(event.kind)) return null;
  if (!ATTACHED.has(event.kind)) {
    return "restricted: this relay keeps specifications and what refers to them";
  }

  const { ids, coordinates } = referencesOf(event);
  if (await holdsAny(db, ids, coordinates)) return null;

  // A deletion request only ever reaches its signer's own events, and a report
  // about an account names it in a `p` alone.
  const keys =
    event.kind === DELETION_KIND
      ? [event.pubkey]
      : event.kind === REPORT_KIND
        ? event.tags.flatMap(([name, value]) =>
            name === "p" && value !== undefined && HEX_64.test(value) ? [value] : [],
          )
        : [];
  if (await holdsAnyBy(db, keys)) return null;

  return "restricted: this refers to nothing this relay keeps";
};
