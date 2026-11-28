import { useEffect, useSyncExternalStore } from "react";
import { answerConsent, consentState, serverConsentState, subscribeOutbox } from "~/lib/outbox";
import { serverSessionState, sessionState, subscribeSession } from "~/lib/session";

export const hostOf = (relay: string): string => relay.replace(/^wss?:\/\//, "").replace(/\/$/, "");

const ANSWER = "cursor-pointer uppercase tracking-[0.14em] text-muted hover:text-ink";

export const ConsentQuestion = ({ relay }: { relay: string }) => (
  <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
    <p className="min-w-0 normal-case tracking-normal text-ink">
      <span title={relay} className="inline-block max-w-[60%] truncate align-bottom">
        {hostOf(relay)}
      </span>{" "}
      asks who you are before it keeps what you sent.
    </p>
    <div className="flex shrink-0 gap-4">
      <button type="button" className={ANSWER} onClick={() => answerConsent(relay, true)}>
        Tell it
      </button>
      <button type="button" className={ANSWER} onClick={() => answerConsent(relay, false)}>
        Not this one
      </button>
    </div>
  </div>
);

/**
 * Questions a report on screen is already asking. The bar leaves those to it,
 * and picks them up when the report goes away unanswered.
 */
const claims = new Map<string, number>();
const claimListeners = new Set<() => void>();
let claimed: ReadonlySet<string> = new Set();

const tell = () => {
  claimed = new Set(claims.keys());
  for (const listener of claimListeners) listener();
};

const subscribeClaims = (listener: () => void) => {
  claimListeners.add(listener);
  return () => claimListeners.delete(listener);
};

const claimedState = () => claimed;

const NOTHING_CLAIMED: ReadonlySet<string> = new Set();

export const useClaim = (relays: string[]) => {
  const key = relays.join(" ");
  useEffect(() => {
    const held = key === "" ? [] : key.split(" ");
    if (held.length === 0) return;
    for (const relay of held) claims.set(relay, (claims.get(relay) ?? 0) + 1);
    tell();
    return () => {
      for (const relay of held) {
        const left = (claims.get(relay) ?? 1) - 1;
        if (left > 0) claims.set(relay, left);
        else claims.delete(relay);
      }
      tell();
    };
  }, [key]);
};

/**
 * For what was sent in the background, a like or a deletion, where no report
 * is on screen to ask in. The relay keeps waiting until it is answered.
 */
export const ConsentBar = () => {
  const session = useSyncExternalStore(subscribeSession, sessionState, serverSessionState);
  const consent = useSyncExternalStore(subscribeOutbox, consentState, serverConsentState);
  const inReport = useSyncExternalStore(subscribeClaims, claimedState, () => NOTHING_CLAIMED);

  const asking = consent.asking.filter((relay) => !inReport.has(relay));
  if (session.pubkey === null || asking.length === 0) return null;

  return (
    <section
      aria-label="Relays asking who you are"
      className="fixed inset-x-0 bottom-0 z-20 border-t border-rule bg-paper"
    >
      <div className="mx-auto max-w-5xl space-y-2 px-4 py-3 font-mono text-[0.6875rem] text-muted sm:px-6">
        {asking.map((relay) => (
          <ConsentQuestion key={relay} relay={relay} />
        ))}
      </div>
    </section>
  );
};
