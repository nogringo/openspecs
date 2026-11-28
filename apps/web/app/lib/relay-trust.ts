import { fetchRelayListEvent, parseRelayEntries, relaySet } from "@openspecs/nostr";
import type { Authenticate, SignAuth } from "./publish";
import { sessionState, signer } from "./session";
import { SessionMismatch } from "./signer";

const ANSWERS_KEY = "openspecs:relay-auth";

export const ANSWERS_VERSION = 1;

/** What a reader answered when a relay asked who they were: by key, then by relay. */
export type Answers = Readonly<Record<string, Readonly<Record<string, boolean>>>>;

export type Answer = { relay: string; trusted: boolean };

const store = (): Storage | undefined =>
  typeof localStorage === "undefined" ? undefined : localStorage;

const normal = (relay: string): string => relaySet([relay])[0] ?? relay;

export const parseAnswers = (input: unknown): Answers => {
  if (typeof input !== "object" || input === null) return {};
  const record = input as Record<string, unknown>;
  if (record.v !== ANSWERS_VERSION || typeof record.keys !== "object" || record.keys === null) {
    return {};
  }

  const answers: Record<string, Record<string, boolean>> = {};
  for (const [pubkey, relays] of Object.entries(record.keys)) {
    if (!/^[0-9a-f]{64}$/.test(pubkey) || typeof relays !== "object" || relays === null) continue;
    const kept: Record<string, boolean> = {};
    for (const [relay, trusted] of Object.entries(relays)) {
      if (typeof trusted === "boolean" && relaySet([relay]).length === 1)
        kept[normal(relay)] = trusted;
    }
    if (Object.keys(kept).length > 0) answers[pubkey] = kept;
  }
  return answers;
};

const EMPTY: Answers = Object.freeze({});

let answers: Answers = EMPTY;
let loaded = false;
const listeners = new Set<() => void>();

const load = (): void => {
  if (loaded) return;
  loaded = true;
  try {
    const raw = store()?.getItem(ANSWERS_KEY);
    answers = raw === null || raw === undefined ? EMPTY : parseAnswers(JSON.parse(raw));
  } catch {
    answers = EMPTY;
  }
};

const write = (next: Answers): void => {
  answers = next;
  try {
    if (Object.keys(next).length === 0) store()?.removeItem(ANSWERS_KEY);
    else store()?.setItem(ANSWERS_KEY, JSON.stringify({ v: ANSWERS_VERSION, keys: next }));
  } catch {}
  for (const listener of listeners) listener();
};

export const subscribeAnswers = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const answersState = (): Answers => {
  load();
  return answers;
};

export const serverAnswersState = (): Answers => EMPTY;

export const answersOf = (all: Answers, me: string): Answer[] =>
  Object.entries(all[me] ?? {})
    .map(([relay, trusted]) => ({ relay, trusted }))
    .sort((a, b) => a.relay.localeCompare(b.relay));

export const rememberAnswer = (me: string, relay: string, trusted: boolean): void => {
  load();
  write({ ...answers, [me]: { ...answers[me], [normal(relay)]: trusted } });
};

/** The relay asks again next time. */
export const forgetAnswer = (me: string, relay: string): void => {
  load();
  const { [normal(relay)]: _, ...rest } = answers[me] ?? {};
  const { [me]: __, ...others } = answers;
  write(Object.keys(rest).length === 0 ? others : { ...others, [me]: rest });
};

/** Uncapped: a relay the reader named fifth is still one they chose. */
const RELAYS_TTL_MS = 30 * 60 * 1000;

const ownRelays = new Map<string, { expiresAt: number; relays: Promise<Set<string>> }>();

const relaysOf = (me: string): Promise<Set<string>> => {
  const held = ownRelays.get(me);
  if (held !== undefined && held.expiresAt > Date.now()) return held.relays;
  const relays = fetchRelayListEvent(me)
    .then(
      (event) =>
        new Set((event === null ? [] : (parseRelayEntries(event) ?? [])).map((entry) => entry.url)),
    )
    .catch(() => new Set<string>());
  ownRelays.set(me, { expiresAt: Date.now() + RELAYS_TTL_MS, relays });
  return relays;
};

/** For when the reader has just published a new list. */
export const forgetOwnRelays = (): void => ownRelays.clear();

/**
 * Whether to tell a relay who this is when it asks: what the reader said about
 * it before, or yes for a relay on their own list, or undefined when nobody
 * knows and the reader has to be asked.
 */
export const trustOf = async (me: string, relay: string): Promise<boolean | undefined> => {
  load();
  const said = answers[me]?.[normal(relay)];
  if (said !== undefined) return said;
  return (await relaysOf(me)).has(normal(relay)) ? true : undefined;
};

/**
 * Never signs on the spot: a trusted relay goes to the outbox, which has the
 * signer answer it without anything else waiting. Undefined with nobody signed
 * in, since there is no name to give.
 */
export const asReader = (): Authenticate | undefined => {
  const me = sessionState().pubkey;
  if (me === null) return undefined;

  return async (relay) => {
    const trusted = await trustOf(me, relay);
    if (trusted === undefined) return "ask";
    return trusted ? "later" : null;
  };
};

/** What the outbox signs a trusted relay's challenge with: the session, as it is now. */
export const sessionAuth = (): Authenticate | undefined => {
  const me = sessionState().pubkey;
  if (me === null) return undefined;

  const sign: SignAuth = async (draft) => {
    const signed = await (await signer()).signEvent(draft);
    if (signed.pubkey !== me) throw new SessionMismatch();
    return signed;
  };
  return async () => sign;
};

export const clearAnswers = (): void => {
  answers = EMPTY;
  loaded = false;
  ownRelays.clear();
  try {
    store()?.removeItem(ANSWERS_KEY);
  } catch {}
};
