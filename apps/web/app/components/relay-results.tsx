import { useSyncExternalStore } from "react";
import { consentState, serverConsentState, subscribeOutbox } from "~/lib/outbox";
import type { RelayResult } from "~/lib/publish";
import { ConsentQuestion, hostOf, useClaim } from "./relay-consent";

/**
 * One square per relay, filled as its answer arrives. The same blocks the key
 * marks are drawn with, and the whole report on one line rather than fourteen:
 * a reader wants to know whether what they sent travelled, not to read a list of
 * hostnames they never chose.
 */
export const Squares = ({ relays, results }: { relays: string[]; results: RelayResult[] }) => (
  <div className="flex flex-wrap gap-1" aria-hidden="true">
    {relays.map((relay) => {
      const result = results.find((answered) => answered.relay === relay);
      const tone =
        result === undefined
          ? "bg-rule"
          : result.accepted
            ? "bg-signal-settled"
            : "bg-signal-closed";
      return (
        <span
          key={relay}
          title={`${hostOf(relay)}${result === undefined ? "" : `: ${result.message}`}`}
          className={`h-2.5 w-2.5 rounded-[1px] ${tone}`}
        />
      );
    })}
  </div>
);

/**
 * What every write in this app reports with, so publishing a comment says what
 * it did in the same words as republishing a document. The refusals are the only
 * part worth reading, and only if asked for.
 *
 * A relay that asked who is writing is asked about here, outside the fold, and
 * counts as unanswered until the reader and their signer have said and the
 * relay has answered.
 */
export const RelayReport = ({
  relays,
  results,
  done,
}: {
  relays: string[];
  results: RelayResult[];
  done: boolean;
}) => {
  const consent = useSyncExternalStore(subscribeOutbox, consentState, serverConsentState);

  const asking: string[] = [];
  const settled: RelayResult[] = [];
  for (const result of results) {
    if (result.waitsFor === undefined) {
      settled.push(result);
      continue;
    }
    if (consent.asking.includes(result.relay)) {
      asking.push(result.relay);
      continue;
    }
    if (consent.signing.includes(result.relay)) continue;
    settled.push(
      consent.answered.get(result.relay) ?? {
        relay: result.relay,
        accepted: false,
        message: result.message,
      },
    );
  }
  useClaim(asking);

  const accepted = settled.filter((result) => result.accepted);
  const refused = settled.filter((result) => !result.accepted);

  return (
    <div className="space-y-2">
      <Squares relays={relays} results={settled} />
      <p aria-live="polite" className="text-muted">
        {done
          ? `Accepted by ${accepted.length} of ${relays.length} relays`
          : `${results.length} of ${relays.length} relays answered`}
      </p>

      {asking.map((relay) => (
        <ConsentQuestion key={relay} relay={relay} />
      ))}

      {done && refused.length > 0 && (
        <details className="normal-case tracking-normal text-muted">
          <summary className="cursor-pointer uppercase tracking-[0.14em] hover:text-ink">
            {refused.length} refused
          </summary>
          <ul className="mt-2 grid grid-cols-[fit-content(50%)_minmax(0,1fr)] gap-x-3 gap-y-1">
            {refused.map((result) => (
              <li key={result.relay} className="col-span-2 grid grid-cols-subgrid">
                <span title={result.relay} className="truncate">
                  {hostOf(result.relay)}
                </span>
                <span className="wrap-anywhere">{result.message}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
};
