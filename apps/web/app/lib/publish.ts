import type { NostrEvent } from "@openspecs/nostr";
import type { SimplePool } from "nostr-tools/pool";
import { withClientTag } from "./client-tag";
import { asReader } from "./relay-trust";
import { sessionState, signer } from "./session";
import { SessionMismatch } from "./signer";

export type RelayResult = {
  relay: string;
  accepted: boolean;
  message: string;
  /**
   * The relay asked who is writing and the outbox holds the event for it now,
   * until the reader says whether to tell it, or until their signer answers.
   */
  waitsFor?: "reader" | "signer";
};

/** The kind 22242 a relay's challenge is answered with. */
export type AuthDraft = { kind: number; created_at: number; tags: string[][]; content: string };

export type SignAuth = (draft: AuthDraft) => Promise<NostrEvent>;

/**
 * What to do about a relay that answered `auth-required`: sign its challenge
 * here, leave it to the reader ("ask") or to the outbox's signer ("later"), or
 * stay unnamed (null).
 */
export type Authenticate = (relay: string) => Promise<SignAuth | "ask" | "later" | null>;

/** A relay that never answers must not leave the report unfinished. */
const TIMEOUT_MS = 8000;

export const NO_ANSWER = "no answer";
export const NOT_REACHED = "not reached";
export const QUIET_AFTER_AUTH = "no answer after signing in";

export const AUTH_REQUIRED = "auth-required:";

const withTimeout = (work: Promise<string>): Promise<string> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work,
    new Promise<string>((_, reject) => {
      timer = setTimeout(() => reject(new Error(NO_ANSWER)), TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
};

const said = (value: unknown, fallback: string): string => {
  const text = value instanceof Error ? value.message : String(value ?? "");
  return text.trim() === "" ? fallback : text.trim();
};

/**
 * A relay nothing could open a socket to says this instead of an answer.
 * `SimplePool.publish` rejects with it since nostr-tools 2.24.2 and resolved
 * with it before, so both sides of a settled promise are read for it: a no one
 * is worth asking again, never a yes.
 */
const UNREACHABLE = "connection failure:";

/** What nostr-tools says for a relay that took the event and went quiet, or hung up. */
const UNANSWERED = /^(publish timed out$|relay connection )/;

/** What it says for a socket already closed, with the whole event quoted after it. */
const UNSENT = "Tried to send message";

/**
 * A relay may refuse without saying why, and a blank line reads as a bug rather
 * than as a refusal, so every outcome gets words.
 */
export const toResult = (relay: string, settled: PromiseSettledResult<string>): RelayResult => {
  const answer =
    settled.status === "rejected"
      ? said(settled.reason, "refused")
      : said(settled.value, "accepted");
  if (answer.startsWith(UNREACHABLE)) return { relay, accepted: false, message: NOT_REACHED };
  if (settled.status === "rejected") {
    if (answer.startsWith(UNSENT)) return { relay, accepted: false, message: NOT_REACHED };
    if (UNANSWERED.test(answer)) return { relay, accepted: false, message: NO_ANSWER };
  }
  return { relay, accepted: settled.status === "fulfilled", message: answer };
};

/** A no worth asking again: the relay was not there, did not answer, or asked for a pause. */
export const transient = (result: RelayResult): boolean =>
  !result.accepted &&
  (result.message === NOT_REACHED ||
    result.message === NO_ANSWER ||
    result.message.startsWith("rate-limited"));

/**
 * What a reader writes never goes through the server: the event travels from
 * their browser straight to the relays. The server only sends copies of what is
 * already signed, and the snapshots `archive.server.ts` signs.
 *
 * Results are handed over one by one, as each relay answers, rather than
 * collected at the end: relays answer in tens of milliseconds or in seconds, and
 * a reader should watch that happen instead of watching nothing. They are
 * returned as well, for a caller that only wants to know how many said yes.
 *
 * A pool of its own, destroyed when the last relay has answered: publishing is a
 * burst to a set of relays chosen for this one event, not a subscription anybody
 * keeps. Unless the caller lends one, to send several events down a socket that
 * has already said who it is.
 */
export const publishTo = async (
  event: unknown,
  relays: string[],
  onResult?: (result: RelayResult) => void,
  { authenticate, pool: lent }: { authenticate?: Authenticate; pool?: SimplePool } = {},
): Promise<RelayResult[]> => {
  if (relays.length === 0) return [];
  const pool = lent ?? (await openPool());
  const results: RelayResult[] = [];

  const record = (result: RelayResult) => {
    results.push(result);
    onResult?.(result);
  };

  try {
    await Promise.all(
      // biome-ignore lint/suspicious/noExplicitAny: the event is served as JSON and checked by each relay
      pool.publish(relays, event as any).map(async (publishing, index) => {
        const relay = relays[index] ?? "";
        const first = await settle(relay, publishing);
        record(
          authenticate !== undefined && !first.accepted && first.message.startsWith(AUTH_REQUIRED)
            ? await withAuth(pool, relay, event, first, authenticate)
            : first,
        );
      }),
    );
  } finally {
    if (lent === undefined) pool.destroy();
  }
  return results;
};

export const openPool = async (): Promise<SimplePool> =>
  new (await import("nostr-tools/pool")).SimplePool();

const settle = (relay: string, work: Promise<string>): Promise<RelayResult> =>
  withTimeout(work).then(
    (value) => toResult(relay, { status: "fulfilled", value }),
    (reason) => toResult(relay, { status: "rejected", reason }),
  );

/**
 * Not worth asking again, unlike the same silence without an AUTH: each try
 * would put another signature in front of the reader.
 */
const afterAuth = (result: RelayResult): RelayResult =>
  !result.accepted && (result.message === NO_ANSWER || result.message === NOT_REACHED)
    ? { ...result, message: QUIET_AFTER_AUTH }
    : result;

/**
 * NIP-42: the challenge holds for the connection it came on, so the AUTH and
 * the second try reuse the socket that was refused. A signer that refuses
 * leaves nostr-tools' `auth` pending for good (it logs and never settles), hence
 * the race against a rejection of our own. Nothing times the signer: somebody
 * reading what they are about to sign takes as long as they take.
 */
const withAuth = async (
  pool: SimplePool,
  relay: string,
  event: unknown,
  refusal: RelayResult,
  authenticate: Authenticate,
): Promise<RelayResult> => {
  const answer = await authenticate(relay).catch(() => null);
  if (answer === "ask") return { ...refusal, waitsFor: "reader" };
  if (answer === "later") return { ...refusal, waitsFor: "signer" };
  if (answer === null) return refusal;

  let declined = false;
  let decline = () => {};
  const declining = new Promise<never>((_, reject) => {
    decline = () => {
      declined = true;
      reject(new Error(refusal.message));
    };
  });

  try {
    const connection = await pool.ensureRelay(relay);
    await Promise.race([
      connection.auth(async (draft) => {
        try {
          // biome-ignore lint/suspicious/noExplicitAny: nostr-tools wants its own branded event type
          return (await answer(draft)) as any;
        } catch (reason) {
          decline();
          throw reason;
        }
      }),
      declining,
    ]);
    // biome-ignore lint/suspicious/noExplicitAny: as above, checked by the relay
    return afterAuth(await settle(relay, connection.publish(event as any)));
  } catch (reason) {
    return declined ? refusal : afterAuth(toResult(relay, { status: "rejected", reason }));
  }
};

export type Draft = {
  kind: number;
  content: string;
  tags: string[][];
  /** Defaults to now. Here so a draft can be dated deliberately. */
  created_at?: number;
};

export type PublishReport = {
  event: NostrEvent;
  results: RelayResult[];
  accepted: number;
};

/**
 * Sign, then publish, and never the other way round. Somebody who cancels in
 * their extension must leave nothing on any relay, and a remote signer that
 * times out must not have half published anything.
 *
 * The relay set may be a promise, because resolving a NIP-65 list costs a round
 * trip and it should happen while its author is looking at their signer's prompt
 * rather than after they have dismissed it.
 *
 * A signature coming back under another key means the signer is signed in as
 * somebody else now. That is not something to publish and quietly attribute: it
 * throws, and the session is what has to be put right.
 *
 * This is also where the app stops naming itself, when the reader has not asked
 * it to. Every draft that reaches a relay is signed here, and a tag has to go
 * before the signature covers it. `publishTo` is left alone on purpose: what it
 * is handed elsewhere is already signed.
 */
export const signDraft = async (draft: Draft): Promise<NostrEvent> => {
  const ready = await signer();
  const event = await ready.signEvent({
    kind: draft.kind,
    content: draft.content,
    tags: withClientTag(draft.tags),
    created_at: draft.created_at ?? Math.floor(Date.now() / 1000),
  });
  if (event.pubkey !== sessionState().pubkey) throw new SessionMismatch();
  return event;
};

export const signAndPublish = async (
  draft: Draft,
  relays: string[] | Promise<string[]>,
  onResult?: (result: RelayResult) => void,
): Promise<PublishReport> => {
  const [event, targets] = await Promise.all([signDraft(draft), relays]);
  const results = await publishAsReader(event, targets, onResult);
  return { event, results, accepted: results.filter((result) => result.accepted).length };
};

/**
 * A relay that asks who is writing is handed to the outbox, which asks the
 * reader about it or has their signer answer it. Either can take as long as it
 * takes, so neither is waited for here: the report finishes, and learns the
 * rest from the outbox. Handed over before the result goes on, so whoever shows
 * it already finds the relay waiting.
 */
export const publishAsReader = async (
  event: NostrEvent,
  relays: string[],
  onResult?: (result: RelayResult) => void,
): Promise<RelayResult[]> => {
  // Imported late: the outbox delivers through this module.
  const { handOver } = await import("./outbox");
  return publishTo(
    event,
    relays,
    (result) => {
      if (result.waitsFor !== undefined) handOver(event, result.relay, result.waitsFor);
      onResult?.(result);
    },
    { authenticate: asReader() },
  );
};

/**
 * Signed by a key made for this one event and forgotten the moment it has
 * signed. What a reader sends when they would rather not be named: nothing
 * ties the event to them, and nothing ties it to anything else either, which
 * is what it is worth to a relay weighing who said it. The session is not
 * consulted, so this works for a reader who has no key at all. The client tag
 * follows the same setting as everything else this browser signs.
 *
 * A relay that asks who is writing is told, by the same key: it learns nothing
 * the event does not already say, so there is nobody to ask first.
 */
export const publishAnonymously = async (
  draft: Draft,
  relays: string[] | Promise<string[]>,
  onResult?: (result: RelayResult) => void,
): Promise<PublishReport> => {
  const { finalizeEvent, generateSecretKey } = await import("nostr-tools/pure");
  const secret = generateSecretKey();
  const sign = (template: AuthDraft) => finalizeEvent(template, secret) as NostrEvent;
  const event = sign({
    kind: draft.kind,
    content: draft.content,
    tags: withClientTag(draft.tags),
    created_at: draft.created_at ?? Math.floor(Date.now() / 1000),
  });
  const results = await publishTo(event, await relays, onResult, {
    authenticate: async () => async (template) => sign(template),
  });
  return { event, results, accepted: results.filter((result) => result.accepted).length };
};
