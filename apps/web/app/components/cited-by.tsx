import { specPath } from "@openspecs/nostr";
import { Link } from "react-router";
import type { Citation } from "~/lib/citations.server";
import { keyTextColor } from "~/lib/color";

export const CITED_BY_ID = "cited-by";

/** NIP-01 is cited by more than a hundred documents, and the discussion sits under this list. */
const SHOWN = 8;

const asDate = (seconds: number): string => new Date(seconds * 1000).toISOString().slice(0, 10);

const Rows = ({ citations }: { citations: Citation[] }) => (
  <ul>
    {citations.map((citation) => (
      <li
        key={`${citation.pubkey}:${citation.identifier}`}
        className="border-t border-rule py-2.5 font-mono"
      >
        <div className="flex items-baseline justify-between gap-4">
          <Link
            to={specPath(citation)}
            className="min-w-0 text-sm leading-snug [overflow-wrap:anywhere] hover:underline hover:decoration-1 hover:underline-offset-4"
          >
            {citation.title}
          </Link>
          <time
            dateTime={new Date(citation.revisedAt * 1000).toISOString()}
            className="shrink-0 text-xs text-muted"
          >
            {asDate(citation.revisedAt)}
          </time>
        </div>
        <p className="mt-0.5 truncate text-xs" style={{ color: keyTextColor(citation.pubkey) }}>
          {citation.by}
        </p>
      </li>
    ))}
  </ul>
);

export const CitedBy = ({ citations }: { citations: Citation[] }) => {
  if (citations.length === 0) return null;
  const rest = citations.slice(SHOWN);

  return (
    <section
      id={CITED_BY_ID}
      className="mt-16 scroll-mt-12 border-t border-rule pt-8 lg:scroll-mt-0"
    >
      <h2 className="mb-5 font-mono text-[0.6875rem] uppercase tracking-[0.18em] text-muted">
        Cited by
      </h2>
      <Rows citations={citations.slice(0, SHOWN)} />
      {rest.length > 0 && (
        <details>
          <summary className="cursor-pointer border-t border-rule py-2.5 font-mono text-xs text-muted hover:text-ink">
            {rest.length} more
          </summary>
          <Rows citations={rest} />
        </details>
      )}
    </section>
  );
};
