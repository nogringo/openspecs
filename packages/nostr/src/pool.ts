import type { Filter } from "nostr-tools/filter";
import { SimplePool } from "nostr-tools/pool";
import { normalizeURL } from "nostr-tools/utils";
import type { NostrEvent } from "./event";

export const DEFAULT_TIMEOUT_MS = 4000;

let shared: SimplePool | null = null;
let avoided = new Set<string>();

const isAvoided = (url: string): boolean => {
  try {
    return avoided.has(normalizeURL(url));
  } catch {
    return false;
  }
};

/** One pool for the whole process: the server keeps its relay connections warm between requests. */
export const relayPool = (): SimplePool => {
  if (shared === null) {
    shared = new SimplePool();
    shared.allowConnectingToRelay = (url) => !isAvoided(url);
  }
  return shared;
};

/**
 * Relays this process never dials. A server that answers as one of them already
 * holds what it would read there, and would only be talking to itself.
 */
export const avoidRelays = (urls: string[]): void => {
  avoided = new Set(relaySet(urls));
};

export const closeRelayPool = (): void => {
  shared?.destroy();
  shared = null;
};

export type RelayOptions = {
  relays?: string[];
  pool?: SimplePool;
  timeoutMs?: number;
};

/** Relay lists in the wild disagree on trailing slashes and case, which would double the connections. */
export const relaySet = (...lists: string[][]): string[] => {
  const urls = new Set<string>();
  for (const url of lists.flat()) {
    if (!/^wss?:\/\//i.test(url.trim())) continue;
    try {
      urls.add(normalizeURL(url.trim()));
    } catch {}
  }
  return [...urls];
};

/**
 * What somebody typed, read as a relay. `relaySet` above takes what a relay list
 * says, which is already a URL. This takes what a person types into a box, where
 * the scheme is the part nobody remembers and `https://` is what the browser bar
 * hands them when they copy the address of a relay's own page.
 */
export const relayUrl = (typed: string): string | null => {
  const value = typed.trim();
  if (value === "") return null;
  const url = /^wss?:\/\//i.test(value) ? value : `wss://${value.replace(/^https?:\/\//i, "")}`;
  return relaySet([url])[0] ?? null;
};

export type RelayEventsListener = (events: NostrEvent[]) => void;

let listener: RelayEventsListener | null = null;

/**
 * Handed every event a relay answers a query with, once the pool has checked its
 * signature. A server keeps them with this, a browser sets nothing.
 */
export const onRelayEvents = (next: RelayEventsListener | null): void => {
  listener = next;
};

export const queryRelays = async (
  relays: string[],
  filter: Filter,
  options: RelayOptions = {},
): Promise<NostrEvent[]> => {
  if (relays.length === 0) return [];
  const pool = options.pool ?? relayPool();
  const events = await pool.querySync(relays, filter, {
    maxWait: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  if (events.length > 0) listener?.(events);
  return events;
};

/** Longer than a page waits: only background work reads a relay whole. */
const READ_TIMEOUT_MS = 15_000;
const READ_PAGE = 200;
const READ_MAX_PAGES = 100;

/** One page, or null when the relay was away, refused, or never said it was done. */
const askRelay = async (
  relay: string,
  filter: Filter,
  options: RelayOptions,
): Promise<NostrEvent[] | null> => {
  if (isAvoided(relay)) return null;
  const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  const connection = await (options.pool ?? relayPool())
    .ensureRelay(relay, { connectionTimeout: timeoutMs })
    .catch(() => null);
  if (connection === null) return null;

  const events: NostrEvent[] = [];
  const answered = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => subscription.close(), timeoutMs);
    const settle = (done: boolean) => {
      clearTimeout(timer);
      resolve(done);
    };
    const subscription = connection.subscribe([filter], {
      onevent: (event) => events.push(event),
      oneose: () => {
        settle(true);
        subscription.close();
      },
      onclose: () => settle(false),
      // Past our own deadline: nostr-tools calls `oneose` when its timer runs out too.
      eoseTimeout: timeoutMs * 2,
    });
  });
  if (events.length > 0) listener?.(events);
  return answered ? events : null;
};

/**
 * Everything one relay holds for a filter, or null when it did not answer to the
 * end. `queryRelays` reads a relay that is down as one that holds nothing, which
 * is the wrong thing to believe before sending it what it seems to lack.
 */
export const readRelay = async (
  relay: string,
  filter: Filter,
  options: RelayOptions & { pageSize?: number } = {},
): Promise<NostrEvent[] | null> => {
  const seen = new Map<string, NostrEvent>();
  let until: number | undefined;
  for (let page = 0; page < READ_MAX_PAGES; page++) {
    const events = await askRelay(
      relay,
      {
        ...filter,
        limit: options.pageSize ?? READ_PAGE,
        ...(until === undefined ? {} : { until }),
      },
      options,
    );
    if (events === null) return null;
    const fresh = events.filter((event) => !seen.has(event.id));
    if (fresh.length === 0) break;
    for (const event of fresh) seen.set(event.id, event);
    // Inclusive, and ended by an empty page rather than a short one, for the
    // reasons `syncSpecs` gives.
    until = Math.min(...events.map((event) => event.created_at));
  }
  return [...seen.values()];
};
