import {
  DEFAULT_RELAYS,
  DELETION_KIND,
  fetchSpec,
  queryRelays,
  relaySet,
  type Spec,
  toCoordinate,
  writeRelaysOf,
} from "@openspecs/nostr";

/**
 * A document as the relays hold it, unless its author asked for it to be
 * deleted: a relay that ignores NIP-09 keeps serving it, and this server would
 * have refused it. The request is asked by `a`, as NIP-09 asks for an address.
 */
export const lookForSpec = async (pubkey: string, identifier: string): Promise<Spec | null> => {
  const coordinate = toCoordinate({ pubkey, identifier });
  const [spec, requests] = await Promise.all([
    fetchSpec({ pubkey, identifier }),
    writeRelaysOf([pubkey]).then((own) =>
      queryRelays(relaySet(DEFAULT_RELAYS, own), {
        kinds: [DELETION_KIND],
        authors: [pubkey],
        "#a": [coordinate],
      }),
    ),
  ]);
  if (spec === null) return null;
  const withdrawn = requests.some(
    (request) =>
      request.pubkey === pubkey &&
      request.created_at >= spec.createdAt &&
      request.tags.some(([name, value]) => name === "a" && value === coordinate),
  );
  return withdrawn ? null : spec;
};
