import { useSyncExternalStore } from "react";
import { hostOf } from "~/components/relay-consent";
import {
  answersOf,
  answersState,
  forgetAnswer,
  serverAnswersState,
  subscribeAnswers,
} from "~/lib/relay-trust";

const HEADING = "font-mono text-[0.6875rem] uppercase tracking-[0.14em] text-muted";

const NOTE = "font-serif text-[0.8125rem] leading-snug text-muted";

const FORGET =
  "shrink-0 font-mono text-[0.6875rem] uppercase tracking-[0.14em] text-muted hover:text-ink";

/** Nothing at all until a relay has asked. */
export const RelayAnswers = ({ me }: { me: string }) => {
  const all = useSyncExternalStore(subscribeAnswers, answersState, serverAnswersState);
  const answers = answersOf(all, me);
  if (answers.length === 0) return null;

  return (
    <section className="space-y-5">
      <h2 className={HEADING}>
        Relays that asked who you are
        <span className="ml-3 normal-case tracking-normal">{answers.length}</span>
      </h2>
      <p className={NOTE}>
        Some relays keep what you send only once they know who you are, like a club that asks your
        name at the door. Yours above are told without asking. These are the others, and what you
        said to each.
      </p>
      <ul className="divide-y divide-rule border-y border-rule">
        {answers.map(({ relay, trusted }) => (
          <li
            key={relay}
            className="flex items-center justify-between gap-4 py-2 font-mono text-xs"
          >
            <span title={relay} className="min-w-0 truncate">
              {hostOf(relay)}
            </span>
            <span className="flex shrink-0 items-center gap-4">
              <span className="text-[0.6875rem] text-muted">{trusted ? "Told" : "Not told"}</span>
              <button
                type="button"
                onClick={() => forgetAnswer(me, relay)}
                title="It will ask again next time"
                className={FORGET}
              >
                Forget
              </button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
};
