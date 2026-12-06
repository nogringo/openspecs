import { type Spec, specPath, toNpub } from "@openspecs/nostr";
import { data, Link } from "react-router";
import { ErrorPage } from "~/components/error-page";
import { Shell } from "~/components/shell";
import { VersionTime } from "~/components/version-time";
import { KINSHIP_FLOOR, loadDiff } from "~/lib/diff.server";
import { loadVersions } from "~/lib/history.server";
import { NOT_FOUND_HEADERS, PAGE_HEADERS } from "~/lib/http";
import { historyPath, versionPath } from "~/lib/paths";
import type { Route } from "./+types/spec-changes";

export async function loader({ params }: Route.LoaderArgs) {
  const versions = await loadVersions(params.author, params.identifier);
  const current = versions?.[0];
  if (versions === null || current === undefined) {
    throw data({ missing: "document" }, { status: 404, headers: NOT_FOUND_HEADERS });
  }
  const from = versions.find((spec) => spec.event.id === params.version);
  const to =
    params.to === undefined ? current : versions.find((spec) => spec.event.id === params.to);
  if (from === undefined || to === undefined) {
    throw data({ missing: "version" }, { status: 404, headers: NOT_FOUND_HEADERS });
  }

  const npub = toNpub(current.pubkey);
  const { html, changed, similarity } = await loadDiff(from.event, to.event);
  const side = (spec: Spec) => ({
    at: spec.createdAt,
    path: spec === current ? specPath(spec) : versionPath(npub, spec.identifier, spec.event.id),
  });
  return {
    title: current.title,
    history: historyPath(npub, current.identifier),
    from: side(from),
    to: side(to),
    changed,
    // Two texts with nearly nothing in common: marking the differences would mark everything.
    html: similarity >= KINSHIP_FLOOR ? html : null,
  };
}

export function headers({ errorHeaders }: Route.HeadersArgs) {
  return errorHeaders ?? PAGE_HEADERS;
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [
    {
      title: loaderData
        ? `${loaderData.title}: what changed | Open Specs`
        : "Not found | Open Specs",
    },
    { name: "robots", content: "noindex" },
  ];
}

const LINK = "text-ink underline decoration-rule underline-offset-2 hover:decoration-current";

export default function SpecChanges({ loaderData }: Route.ComponentProps) {
  const { title, history, from, to, changed, html } = loaderData;

  return (
    <Shell>
      <main className="mx-auto max-w-5xl px-6 py-12 sm:py-16">
        <p className="font-mono text-[0.6875rem] uppercase tracking-[0.18em] text-muted">
          What changed
        </p>
        <h1 className="mt-4 font-mono text-3xl font-medium leading-tight tracking-tight sm:text-4xl">
          {title}
        </h1>
        <p className="mt-4 max-w-2xl font-serif text-lg leading-relaxed text-muted">
          From{" "}
          <Link to={from.path} className={LINK}>
            <VersionTime at={from.at} />
          </Link>{" "}
          to{" "}
          <Link to={to.path} className={LINK}>
            <VersionTime at={to.at} />
          </Link>
          .
        </p>
        <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-2 font-mono text-xs">
          {changed && html !== null && (
            <>
              <span className="diff-key-ins rounded-sm px-2 py-1">added</span>
              <span className="diff-key-del rounded-sm px-2 py-1">removed</span>
            </>
          )}
          <Link
            to={history}
            className="text-muted underline decoration-rule underline-offset-2 hover:text-ink hover:decoration-current"
          >
            All versions
          </Link>
        </div>

        <div className="mx-auto mt-14 max-w-[40rem]">
          {!changed ? (
            <p className="font-serif text-lg leading-relaxed text-muted">The text is the same.</p>
          ) : html === null ? (
            <p className="font-serif text-lg leading-relaxed text-muted">
              Nearly all of it was rewritten, so there is little to compare. Each version is better
              read on its own.
            </p>
          ) : (
            // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized by the same pipeline as a page
            <div className="doc" dangerouslySetInnerHTML={{ __html: html }} />
          )}
        </div>
      </main>
    </Shell>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <ErrorPage error={error} />;
}
