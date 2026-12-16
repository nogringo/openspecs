import {
  avoidRelays,
  type NostrEvent,
  nostrEventSchema,
  parsePubkey,
  relaySet,
} from "@openspecs/nostr";
import { type Filter, matchFilters } from "nostr-tools/filter";
import { getEventHash, verifyEvent } from "nostr-tools/pure";
import { IDENTITY_KINDS, refusal } from "./admission.server";
import { type Db, database, reportDatabase } from "./db.server";
import {
  forgetStrangers,
  holdsAny,
  isDeleted,
  keepEvents,
  onKept,
  queryEvents,
  type SaveOptions,
  storable,
} from "./store.server";

/** About six times the largest document or snapshot kept when this was set. */
export const MAX_MESSAGE_BYTES = 512 * 1024;
/** The most events one filter is answered with, and what a filter with no `limit` gets. */
export const MAX_LIMIT = 500;
const MAX_SUBSCRIPTIONS = 100;
const MAX_FILTERS = 20;
/** Each value is a query parameter, and this site's own clients send at most 200. */
const MAX_VALUES = 1000;
const MAX_EVENT_TAGS = 2000;
/** A replaceable event dated in the future would hide every real update until that date. */
const MAX_FUTURE_S = 15 * 60;
const MAX_SUBSCRIPTION_ID = 64;
const MAX_KIND = 65535;
const HEX_64 = /^[0-9a-f]{64}$/;

export type Rate = { burst: number; perSecond: number };

/** Per address: a page that publishes a few events at once, then one a second. */
const WRITES: Rate = { burst: 60, perSecond: 1 };
/** Per address: a page opens dozens of subscriptions as it loads. */
const READS: Rate = { burst: 120, perSecond: 10 };

/** A week for a new key to write something more than who it is. */
const STRANGER_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_MS = 60 * 60 * 1000;

/** NIP-11, what a client can read about this relay before writing to it. */
export const information = (env: NodeJS.ProcessEnv = process.env) => {
  const pubkey = parsePubkey(env.OPENSPECS_RELAY_PUBKEY ?? "");
  return {
    name: "Open Specs",
    description:
      "Nostr specifications and the conversations about them, as Open Specs shows them. Anyone can read everything here. Anyone can write a specification (kind 30817), and what refers to one kept here: comments, reactions, zap receipts, reports, snapshots and deletion requests. Profiles, relay lists, mute lists and media server lists are taken from any key, and removed after a week if the key writes nothing else.",
    ...(pubkey === null ? {} : { pubkey }),
    software: "https://github.com/nogringo/openspecs",
    supported_nips: [1, 9, 11],
    limitation: {
      max_message_length: MAX_MESSAGE_BYTES,
      max_subscriptions: MAX_SUBSCRIPTIONS,
      max_subid_length: MAX_SUBSCRIPTION_ID,
      max_limit: MAX_LIMIT,
      default_limit: MAX_LIMIT,
      max_event_tags: MAX_EVENT_TAGS,
      created_at_upper_limit: MAX_FUTURE_S,
      auth_required: false,
      payment_required: false,
      restricted_writes: true,
    },
  };
};

/** The address this server answers as a relay at: its public URL, over a websocket. */
export const ownRelays = (publicUrl = process.env.OPENSPECS_PUBLIC_URL ?? ""): string[] => {
  try {
    const { protocol, host } = new URL(publicUrl.trim());
    return relaySet([`${protocol === "http:" ? "ws" : "wss"}://${host}`]);
  } catch {
    return [];
  }
};

/** Past this many addresses, the ones whose bucket has refilled are forgotten. */
const MAX_TRACKED = 10_000;

/**
 * A token bucket per address: 0 when there was a token to take, otherwise how
 * many milliseconds until there is one.
 */
export const createLimiter = (rate: Rate, now: () => number = Date.now) => {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const refilled = (bucket: { tokens: number; at: number }, at: number) =>
    Math.min(rate.burst, bucket.tokens + ((at - bucket.at) / 1000) * rate.perSecond);

  return (address: string): number => {
    const at = now();
    if (buckets.size > MAX_TRACKED) {
      for (const [key, bucket] of buckets) {
        if (refilled(bucket, at) >= rate.burst) buckets.delete(key);
      }
    }
    const bucket = buckets.get(address) ?? { tokens: rate.burst, at };
    bucket.tokens = refilled(bucket, at);
    bucket.at = at;
    buckets.set(address, bucket);
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - bucket.tokens) / rate.perSecond) * 1000);
  };
};

const isWhole = (item: unknown): item is number => Number.isSafeInteger(item);
const isHex = (item: unknown): item is string => typeof item === "string" && HEX_64.test(item);
const isText = (item: unknown): item is string => typeof item === "string";
const listOf = <T>(field: unknown, valid: (item: unknown) => item is T): field is T[] =>
  Array.isArray(field) && field.every(valid);

/** A filter as NIP-01 writes it, or why it is refused, as the message of a `CLOSED`. */
export const parseFilter = (value: unknown): Filter | string => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "invalid: a filter is a JSON object";
  }
  const filter: Filter = {};
  for (const [key, field] of Object.entries(value)) {
    if (Array.isArray(field) && field.length > MAX_VALUES) {
      return `invalid: at most ${MAX_VALUES} values in ${key}`;
    }
    if (key === "ids" || key === "authors") {
      if (!listOf(field, isHex)) return `invalid: ${key} must be 64-character lowercase hex`;
      filter[key] = field;
    } else if (key === "kinds") {
      if (!listOf(field, isWhole)) return "invalid: kinds must be whole numbers";
      // One out of range matches nothing, and the column would refuse it.
      filter.kinds = field.filter((kind) => kind >= 0 && kind <= MAX_KIND);
    } else if (key === "since" || key === "until" || key === "limit") {
      if (!isWhole(field) || field < 0) return `invalid: ${key} must be a whole number`;
      filter[key] = field;
    } else if (/^#[a-zA-Z]$/.test(key)) {
      if (key === "#e" || key === "#p") {
        if (!listOf(field, isHex)) return `invalid: ${key} must be 64-character lowercase hex`;
      } else if (!listOf(field, isText)) {
        return `invalid: ${key} must be a list of strings`;
      }
      filter[key as `#${string}`] = field;
    } else if (key === "search") {
      return "unsupported: search is not supported here";
    } else {
      return "unsupported: filter contains unknown elements";
    }
  }
  return filter;
};

type Subscription = {
  filters: Filter[];
  /** What the stored answer already sent, until `EOSE`: a live event can land while it is read. */
  sent: Set<string> | null;
};

type Connection = {
  /** Settles once the message is written out, which is how a slow reader slows the sending. */
  send: (message: unknown[]) => Promise<void>;
  subscriptions: Map<string, Subscription>;
  /** Where it comes from, as far as rates are concerned. */
  address: string;
};

export type RelayOptions = {
  database?: () => Promise<Db | null>;
  /** What a save added, or null when there was nowhere to keep it. */
  keep?: (events: NostrEvent[], options: SaveOptions) => Promise<NostrEvent[] | null>;
  /** Milliseconds, as `Date.now` gives them. */
  now?: () => number;
  writes?: Rate;
  reads?: Rate;
};

/**
 * The relay this server runs over its own database: reads answer from what it
 * keeps, and writes go into it when the admission rule takes them.
 */
export const createRelay = (options: RelayOptions = {}) => {
  const open = options.database ?? database;
  const keep = options.keep ?? keepEvents;
  const now = options.now ?? Date.now;
  const writes = createLimiter(options.writes ?? WRITES, now);
  const reads = createLimiter(options.reads ?? READS, now);
  const connections = new Set<Connection>();

  const subscribe = async (connection: Connection, id: unknown, raw: unknown[]): Promise<void> => {
    if (typeof id !== "string" || id.length === 0 || id.length > MAX_SUBSCRIPTION_ID) {
      void connection.send([
        "NOTICE",
        `invalid: a subscription id is 1 to ${MAX_SUBSCRIPTION_ID} characters`,
      ]);
      return;
    }
    // A REQ under an id already in use replaces that subscription, even one it fails to open.
    connection.subscriptions.delete(id);
    const refuse = (...reason: string[]) => void connection.send(["CLOSED", id, ...reason]);

    const wait = reads(connection.address);
    if (wait > 0) {
      refuse("rate-limited: slow down", String(wait));
      return;
    }
    if (connection.subscriptions.size >= MAX_SUBSCRIPTIONS) {
      refuse(`rate-limited: at most ${MAX_SUBSCRIPTIONS} subscriptions open on one connection`);
      return;
    }
    if (raw.length === 0 || raw.length > MAX_FILTERS) {
      refuse(`invalid: a REQ carries 1 to ${MAX_FILTERS} filters`);
      return;
    }
    const filters: Filter[] = [];
    for (const value of raw) {
      const parsed = parseFilter(value);
      if (typeof parsed === "string") {
        refuse(parsed);
        return;
      }
      filters.push(parsed);
    }

    const subscription: Subscription = { filters, sent: new Set() };
    connection.subscriptions.set(id, subscription);
    const current = () => connection.subscriptions.get(id) === subscription;
    const fail = (reason: string) => {
      if (!current()) return;
      connection.subscriptions.delete(id);
      refuse(reason);
    };

    const db = await open();
    if (db === null) {
      fail("error: this relay has no database to read");
      return;
    }
    for (const filter of filters) {
      let found: NostrEvent[];
      try {
        found = await queryEvents(db, {
          ...filter,
          limit: Math.min(filter.limit ?? MAX_LIMIT, MAX_LIMIT),
        });
      } catch (error) {
        reportDatabase(error);
        fail("error: could not read the database");
        return;
      }
      for (const event of found) {
        if (!current()) return;
        if (subscription.sent?.has(event.id)) continue;
        subscription.sent?.add(event.id);
        await connection.send(["EVENT", id, event]);
      }
    }
    if (!current()) return;
    subscription.sent = null;
    void connection.send(["EOSE", id]);
  };

  /** Why an event that parsed is refused before the database is asked, or null. */
  const malformed = (event: NostrEvent): string | null => {
    if (event.kind > MAX_KIND) return `invalid: a kind is at most ${MAX_KIND}`;
    if (event.tags.length > MAX_EVENT_TAGS) return `invalid: at most ${MAX_EVENT_TAGS} tags`;
    if (event.created_at > now() / 1000 + MAX_FUTURE_S) {
      return "invalid: created_at is more than 15 minutes ahead of this relay's clock";
    }
    if (getEventHash(event) !== event.id) return "invalid: the id is not the hash of the event";
    if (!verifyEvent(event)) return "invalid: bad signature";
    if (!storable(event)) return "invalid: this event cannot be stored";
    return null;
  };

  /** Why the database refuses it, or null. Asked in this order so `OK` says the likeliest reason. */
  const unwanted = async (db: Db, event: NostrEvent): Promise<string | null> => {
    if (await holdsAny(db, [event.id], [])) return "duplicate: already have this event";
    const refused = await refusal(db, event);
    if (refused !== null) return refused;
    if (await isDeleted(db, event)) return "blocked: its author deleted it";
    return null;
  };

  const publish = async (connection: Connection, raw: unknown): Promise<void> => {
    const parsed = nostrEventSchema.safeParse(raw);
    if (!parsed.success) {
      const id =
        typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string"
          ? raw.id
          : null;
      void connection.send(
        id === null
          ? ["NOTICE", "invalid: not a well-formed event"]
          : ["OK", id, false, "invalid: not a well-formed event"],
      );
      return;
    }
    const event = parsed.data;
    const answer = (accepted: boolean, ...message: string[]) =>
      void connection.send(["OK", event.id, accepted, ...message]);

    // Before the signature is checked, which is the costly part.
    const wait = writes(connection.address);
    if (wait > 0) {
      answer(false, "rate-limited: slow down", String(wait));
      return;
    }
    const broken = malformed(event);
    if (broken !== null) {
      answer(false, broken);
      return;
    }
    const db = await open();
    if (db === null) {
      answer(false, "error: this relay has no database to keep it in");
      return;
    }
    let reason: string | null;
    try {
      reason = await unwanted(db, event);
    } catch (error) {
      reportDatabase(error);
      answer(false, "error: could not read the database");
      return;
    }
    if (reason !== null) {
      answer(reason.startsWith("duplicate:"), reason);
      return;
    }

    const fresh = await keep([event], { writtenHere: true });
    if (fresh === null) answer(false, "error: could not keep it, try again later");
    else if (fresh.some((kept) => kept.id === event.id)) answer(true, "");
    else answer(true, "duplicate: a newer version is already here");
  };

  const receive = async (connection: Connection, data: string): Promise<void> => {
    let message: unknown;
    try {
      message = JSON.parse(data);
    } catch {
      message = null;
    }
    const [type, first, ...rest] = Array.isArray(message) ? message : [];
    if (type === "EVENT") await publish(connection, first);
    else if (type === "REQ") await subscribe(connection, first, rest);
    else if (type === "CLOSE") {
      if (typeof first === "string") connection.subscriptions.delete(first);
    } else if (reads(connection.address) === 0) {
      void connection.send([
        "NOTICE",
        typeof type === "string"
          ? `unsupported: ${type.slice(0, 32)}`
          : "invalid: a message is a JSON array that starts with its type",
      ]);
    }
  };

  return {
    /**
     * One websocket: what it receives goes in here, and `send` is how this
     * answers it. `address` is who it counts against.
     */
    connect: (send: (data: string) => Promise<void> | void, address: string) => {
      const connection: Connection = {
        send: async (message) => send(JSON.stringify(message)),
        subscriptions: new Map(),
        address,
      };
      connections.add(connection);
      return {
        receive: (data: string): Promise<void> =>
          receive(connection, data).catch((error: unknown) => {
            console.error("The relay failed on a message:", error);
            void connection.send(["NOTICE", "error: something went wrong with that message"]);
          }),
        close: (): void => {
          connections.delete(connection);
          connection.subscriptions.clear();
        },
      };
    },

    /** Hands every open subscription what was just kept and matches it. `limit` is for stored events only. */
    broadcast: (events: NostrEvent[]): void => {
      for (const connection of connections) {
        for (const [id, subscription] of connection.subscriptions) {
          for (const event of events) {
            if (!matchFilters(subscription.filters, event)) continue;
            if (subscription.sent?.has(event.id)) continue;
            subscription.sent?.add(event.id);
            void connection.send(["EVENT", id, event]);
          }
        }
      }
    },
  };
};

export const relay = createRelay();

avoidRelays(ownRelays());

onKept((events) => relay.broadcast(events));

const cleanUp = async (): Promise<void> => {
  const db = await database();
  if (db === null) return;
  try {
    const before = new Date(Date.now() - STRANGER_GRACE_MS);
    const gone = await forgetStrangers(db, IDENTITY_KINDS, before);
    if (gone > 0) console.log(`Relay: removed ${gone} events of keys that wrote nothing else`);
  } catch (error) {
    reportDatabase(error);
  }
};

setInterval(() => void cleanUp(), CLEANUP_MS).unref();
