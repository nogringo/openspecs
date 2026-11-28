import { type NostrEvent, nostrEventSchema } from "@openspecs/nostr";
import type { SimplePool } from "nostr-tools/pool";
import {
  AUTH_REQUIRED,
  NOT_REACHED,
  openPool,
  publishTo,
  type RelayResult,
  transient,
} from "./publish";
import { asReader, rememberAnswer, sessionAuth } from "./relay-trust";
import { sessionState, subscribeSession } from "./session";

const OUTBOX_KEY = "openspecs:outbox";

export const OUTBOX_VERSION = 1;

/** A relay gets a day of tries. One that is down for a day is not being written to. */
const MAX_AGE_S = 24 * 60 * 60;

/** How long after a round that left something behind the next one is tried. */
const RETRY_MS = 60_000;

/**
 * A signed event and the relays that have not taken it yet. The relays that
 * asked who is writing wait apart: in `waiting` until the reader says whether
 * to tell them, in `signing` until their signer has.
 */
export type Parcel = {
  event: NostrEvent;
  relays: string[];
  since: number;
  waiting?: string[];
  signing?: string[];
};

type Held = "waiting" | "signing";

const strings = (input: unknown): string[] =>
  Array.isArray(input) ? input.filter((item): item is string => typeof item === "string") : [];

const owes = (parcel: Parcel): boolean =>
  parcel.relays.length > 0 ||
  (parcel.waiting?.length ?? 0) > 0 ||
  (parcel.signing?.length ?? 0) > 0;

const holding = (parcel: Parcel, held: Held, relay: string): boolean =>
  parcel[held]?.includes(relay) ?? false;

const hold = (parcel: Parcel, held: Held, relay: string): void => {
  parcel.relays = parcel.relays.filter((owed) => owed !== relay);
  parcel[held] = [...new Set([...(parcel[held] ?? []), relay])];
};

const release = (parcel: Parcel, held: Held, relay: string): void => {
  const left = (parcel[held] ?? []).filter((other) => other !== relay);
  if (left.length > 0) parcel[held] = left;
  else delete parcel[held];
};

const store = (): Storage | undefined =>
  typeof localStorage === "undefined" ? undefined : localStorage;

export const parseOutbox = (input: unknown): Parcel[] => {
  if (typeof input !== "object" || input === null) return [];
  const record = input as Record<string, unknown>;
  if (record.v !== OUTBOX_VERSION || !Array.isArray(record.parcels)) return [];

  const parcels: Parcel[] = [];
  for (const item of record.parcels as unknown[]) {
    if (typeof item !== "object" || item === null) continue;
    const parcel = item as Record<string, unknown>;
    const event = nostrEventSchema.safeParse(parcel.event);
    if (!event.success || !Array.isArray(parcel.relays)) continue;
    if (typeof parcel.since !== "number" || !Number.isFinite(parcel.since)) continue;
    const read: Parcel = {
      event: event.data,
      relays: strings(parcel.relays),
      since: Math.floor(parcel.since),
    };
    for (const held of ["waiting", "signing"] as const) {
      const relays = strings(parcel[held]);
      if (relays.length > 0) read[held] = relays;
    }
    if (owes(read)) parcels.push(read);
  }
  return parcels;
};

/**
 * Where the relays handed over stand, for whatever shows them: the ones
 * waiting on the reader, the ones waiting on their signer, and what the others
 * answered once they were sent to.
 */
export type Consent = {
  asking: string[];
  signing: string[];
  answered: ReadonlyMap<string, RelayResult>;
};

const NO_CONSENT: Consent = Object.freeze({ asking: [], signing: [], answered: new Map() });

/**
 * Held in memory and written through: a browser that refuses storage still
 * delivers what was signed in this tab, and one that allows it delivers what
 * was signed in the last.
 */
let parcels: Parcel[] = [];
let loaded = false;
let started = false;
let flushing: Promise<void> | null = null;
let again = false;
let retry: ReturnType<typeof setTimeout> | null = null;

/** Only relays some report is following, so a like sent elsewhere never rewrites one. */
const followed = new Set<string>();
const answered = new Map<string, RelayResult>();
let consent: Consent = NO_CONSENT;
const listeners = new Set<() => void>();

const recount = (): void => {
  const held = (key: Held) => [...new Set(parcels.flatMap((parcel) => parcel[key] ?? []))];
  consent = { asking: held("waiting"), signing: held("signing"), answered: new Map(answered) };
};

const changed = (): void => {
  recount();
  for (const listener of listeners) listener();
};

const load = (): void => {
  if (loaded) return;
  loaded = true;
  try {
    const raw = store()?.getItem(OUTBOX_KEY);
    parcels = raw === null || raw === undefined ? [] : parseOutbox(JSON.parse(raw));
  } catch {
    parcels = [];
  }
  // Not `changed`: this runs inside a render, where nobody may be told anything.
  recount();
};

const save = (): void => {
  parcels = parcels.filter(owes);
  try {
    if (parcels.length === 0) store()?.removeItem(OUTBOX_KEY);
    else store()?.setItem(OUTBOX_KEY, JSON.stringify({ v: OUTBOX_VERSION, parcels }));
  } catch {}
  changed();
};

const note = (result: RelayResult): void => {
  if (followed.has(result.relay)) answered.set(result.relay, result);
};

const online = (): boolean => typeof navigator === "undefined" || navigator.onLine !== false;

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** What is still owed, in the order it was signed. */
export const pendingParcels = (): Parcel[] => {
  load();
  return parcels;
};

export const subscribeOutbox = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const consentState = (): Consent => {
  load();
  return consent;
};

export const serverConsentState = (): Consent => NO_CONSENT;

const signingRuns = new Set<string>();

/**
 * In the background, only with a signer somebody has already opened: a reload
 * alone opens nothing. Straight after a click, `open` lets it be opened.
 */
const canSign = (open: boolean): boolean => {
  const session = sessionState();
  return session.pubkey !== null && (open || session.status === "ready");
};

/**
 * One run per relay, beside the rounds: one socket, one signature, and then
 * everything waiting on that relay goes down that socket. The signer gets as
 * long as its owner takes, and nothing else waits on it.
 *
 * A challenge left unsigned (refused, or the signer could not be opened) ends
 * the run for every event waiting on the relay: nostr-tools holds on to that
 * unanswered AUTH for the life of the socket, so the next one would never come.
 */
const signFor = (relay: string, open = false): void => {
  if (signingRuns.has(relay) || typeof window === "undefined" || !canSign(open)) return;
  const authenticate = sessionAuth();
  if (authenticate === undefined) return;
  signingRuns.add(relay);

  void (async () => {
    let pool: SimplePool | undefined;
    try {
      pool = await openPool();
      for (;;) {
        const parcel = parcels.find((each) => holding(each, "signing", relay));
        if (parcel === undefined) break;
        const [result = { relay, accepted: false, message: NOT_REACHED }] = await publishTo(
          parcel.event,
          [relay],
          undefined,
          { authenticate, pool },
        ).catch(() => []);

        const unsigned = !result.accepted && result.message.startsWith(AUTH_REQUIRED);
        const settled = unsigned
          ? parcels.filter((each) => holding(each, "signing", relay))
          : [parcel];
        for (const each of settled) {
          release(each, "signing", relay);
          if (transient(result)) each.relays.push(relay);
        }
        note(result);
        save();
        if (unsigned) break;
      }
    } catch {
    } finally {
      pool?.destroy();
      signingRuns.delete(relay);
    }
    if (parcels.some((each) => each.relays.length > 0)) flushSoon();
  })();
};

const resumeSigning = (): void => {
  for (const relay of new Set(parcels.flatMap((parcel) => parcel.signing ?? []))) {
    signFor(relay);
  }
};

/**
 * Leaves the parcel holding what is still owed after this round. Only what
 * settled is taken off, since a relay can be handed over while this runs.
 */
const deliver = async (parcel: Parcel): Promise<void> => {
  if (parcel.relays.length === 0) return;
  const settled = new Set<string>();
  const signing: string[] = [];
  try {
    await publishTo(
      parcel.event,
      [...parcel.relays],
      (result) => {
        if (result.waitsFor !== undefined) {
          hold(parcel, result.waitsFor === "reader" ? "waiting" : "signing", result.relay);
          if (result.waitsFor === "signer") signing.push(result.relay);
          return;
        }
        note(result);
        if (!transient(result)) settled.add(result.relay);
      },
      { authenticate: asReader() },
    );
  } catch {}
  parcel.relays = parcel.relays.filter((relay) => !settled.has(relay));
  for (const relay of signing) signFor(relay);
};

const round = async (): Promise<void> => {
  const now = nowSeconds();
  parcels = parcels.filter((parcel) => now - parcel.since < MAX_AGE_S);
  save();
  for (const parcel of [...parcels]) {
    await deliver(parcel);
  }
  save();
};

/**
 * One round at a time. A parcel signed mid-round sets `again`, so it follows
 * the round rather than waiting for the retry. What waits on the reader or on
 * their signer is not retried here: the answer is what sends it.
 */
export const flush = (): Promise<void> => {
  load();
  if (typeof window === "undefined" || parcels.length === 0 || !online()) {
    return Promise.resolve();
  }
  if (flushing !== null) return flushing;

  flushing = round().then(() => {
    flushing = null;
    if (again) {
      again = false;
      void flush();
      return;
    }
    if (parcels.some((parcel) => parcel.relays.length > 0) && retry === null) {
      retry = setTimeout(() => {
        retry = null;
        void flush();
      }, RETRY_MS);
    }
  });
  return flushing;
};

const flushSoon = (): void => {
  if (flushing !== null) again = true;
  else void flush();
};

/**
 * Written down before the first relay is tried: a tab closed a second after the
 * click still has the event, and the next visit sends it.
 */
export const enqueue = (event: NostrEvent, relays: string[]): void => {
  load();
  const held = parcels.find((parcel) => parcel.event.id === event.id);
  const fresh = relays.filter(
    (relay) =>
      held === undefined ||
      !(
        held.relays.includes(relay) ||
        holding(held, "waiting", relay) ||
        holding(held, "signing", relay)
      ),
  );
  if (fresh.length === 0) return;
  if (held === undefined) parcels.push({ event, relays: fresh, since: nowSeconds() });
  else held.relays.push(...fresh);
  save();
  flushSoon();
};

/**
 * A relay that asked who is writing, while somebody was watching a report: kept
 * here until the reader answers, or until their signer has.
 */
export const handOver = (event: NostrEvent, relay: string, to: "reader" | "signer"): void => {
  load();
  let parcel = parcels.find((each) => each.event.id === event.id);
  if (parcel === undefined) {
    parcel = { event, relays: [], since: nowSeconds() };
    parcels.push(parcel);
  }
  hold(parcel, to === "reader" ? "waiting" : "signing", relay);
  followed.add(relay);
  answered.delete(relay);
  save();
  if (to === "signer") signFor(relay, true);
};

/**
 * Kept for every later write, and applied at once to everything that was
 * waiting on this relay.
 */
export const answerConsent = (relay: string, trusted: boolean): void => {
  load();
  const me = sessionState().pubkey;
  if (me !== null) rememberAnswer(me, relay, trusted);

  for (const parcel of parcels) {
    if (!holding(parcel, "waiting", relay)) continue;
    release(parcel, "waiting", relay);
    if (trusted) hold(parcel, "signing", relay);
  }
  answered.delete(relay);
  save();
  if (trusted) signFor(relay, true);
};

/** Called once per page load, from the frame every page shares. */
export const startOutbox = (): void => {
  if (started || typeof window === "undefined") return;
  started = true;
  load();
  window.addEventListener("online", () => void flush());
  // A remote signer opens on the first thing somebody signs, not on a reload.
  subscribeSession(resumeSigning);
  resumeSigning();
  void flush();
};

export const clearOutbox = (): void => {
  parcels = [];
  loaded = false;
  started = false;
  flushing = null;
  again = false;
  if (retry !== null) clearTimeout(retry);
  retry = null;
  followed.clear();
  answered.clear();
  signingRuns.clear();
  consent = NO_CONSENT;
  try {
    store()?.removeItem(OUTBOX_KEY);
  } catch {}
};
