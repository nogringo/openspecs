import { type NostrEvent, queryRelays, readRelay, relayPool, SPEC_KIND } from "@openspecs/nostr";
import type { SimplePool } from "nostr-tools/pool";

export type RelayResult = { relay: string; accepted: boolean; message: string };

const TIMEOUT_MS = 10_000;

/**
 * `SimplePool.publish` resolves rather than rejects when it never reached the
 * relay at all, so an unreachable relay would otherwise be counted as one that
 * accepted what was never sent.
 */
const UNREACHABLE = "connection failure:";

const said = (value: unknown, fallback: string): string => {
  const text = value instanceof Error ? value.message : String(value ?? "");
  return text.trim() === "" ? fallback : text.trim();
};

const answered = (relay: string, settled: PromiseSettledResult<string>): RelayResult => {
  if (settled.status === "rejected") {
    return { relay, accepted: false, message: said(settled.reason, "refused") };
  }
  const answer = said(settled.value, "accepted");
  return answer.startsWith(UNREACHABLE)
    ? { relay, accepted: false, message: "not reached" }
    : { relay, accepted: true, message: answer };
};

const timed = (work: Promise<string>): Promise<string> =>
  Promise.race([
    work,
    new Promise<string>((_, reject) => {
      setTimeout(() => reject(new Error("no answer")), TIMEOUT_MS).unref();
    }),
  ]);

export const publishEvent = async (
  event: NostrEvent,
  relays: string[],
  pool: SimplePool = relayPool(),
): Promise<RelayResult[]> => {
  const settled = await Promise.allSettled(
    pool.publish(relays, event).map((answer) => timed(answer)),
  );
  return settled.map((result, index) => answered(relays[index] ?? "", result));
};

/** The revision a relay holds at each identifier. */
export type Held = Map<string, NostrEvent>;

/**
 * Relays keep serving revisions they have already replaced, so the newest wins,
 * and a tie goes to the lowest id as NIP-01 asks.
 */
export const newestByIdentifier = (events: Iterable<NostrEvent>): Held => {
  const newest: Held = new Map();
  for (const event of events) {
    const identifier = event.tags.find((tag) => tag[0] === "d")?.[1] ?? "";
    const held = newest.get(identifier);
    const newer =
      held === undefined ||
      event.created_at > held.created_at ||
      (event.created_at === held.created_at && event.id < held.id);
    if (newer) newest.set(identifier, event);
  }
  return newest;
};

/**
 * What each relay holds of a corpus, one by one, so a run can tell a document
 * no relay has from one that only some of them lack.
 *
 * A relay that does not answer stops the run: read as an empty one, it would
 * have the whole corpus signed again.
 */
export const heldByRelay = async (
  pubkey: string,
  relays: string[],
  pool?: SimplePool,
): Promise<Map<string, Held>> =>
  new Map(
    await Promise.all(
      relays.map(async (relay): Promise<[string, Held]> => {
        const events = await readRelay(
          relay,
          { kinds: [SPEC_KIND], authors: [pubkey] },
          { pool, timeoutMs: TIMEOUT_MS },
        );
        if (events === null) throw new Error(`${relay} did not answer, nothing more was sent`);
        return [relay, newestByIdentifier(events)];
      }),
    ),
  );

/**
 * The replaceable events a set of keys hold now, keyed by `pubkey:kind`. Same
 * reason as above: what is already published is what a run does not repeat.
 */
export const liveReplaceable = async (
  authors: string[],
  kinds: number[],
  relays: string[],
  pool?: SimplePool,
): Promise<Map<string, NostrEvent>> => {
  const live = new Map<string, NostrEvent>();
  if (relays.length === 0 || authors.length === 0) return live;

  const events = await queryRelays(relays, { kinds, authors }, { pool, timeoutMs: TIMEOUT_MS });
  for (const event of events) {
    const key = `${event.pubkey}:${event.kind}`;
    const held = live.get(key);
    const newer =
      held === undefined ||
      event.created_at > held.created_at ||
      (event.created_at === held.created_at && event.id < held.id);
    if (newer) live.set(key, event);
  }

  return live;
};
