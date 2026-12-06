import { specPath } from "@openspecs/nostr";
import { data, Link, redirect } from "react-router";
import { ErrorPage } from "~/components/error-page";
import { Shell } from "~/components/shell";
import { SpecTags } from "~/components/spec-tags";
import { VersionTime } from "~/components/version-time";
import { loadVersions } from "~/lib/history.server";
import { NOT_FOUND_HEADERS, PAGE_HEADERS } from "~/lib/http";
import { changesPath, historyPath } from "~/lib/paths";
import { renderSpec } from "~/lib/specs.server";
import type { Route } from "./+types/spec-version";

export async function loader({ params }: Route.LoaderArgs) {
  const versions = await loadVersions(params.author, params.identifier);
  const version = versions?.find((spec) => spec.event.id === params.version);
  if (version === undefined) {
    throw data(
      { missing: versions === null ? "document" : "version" },
      { status: 404, headers: NOT_FOUND_HEADERS },
    );
  }
  // Not a permanent redirect: the current version is the next one to be replaced.
  if (version === versions?.[0]) throw redirect(specPath(version));
  return { page: (await renderSpec(version)).page };
}

export function headers({ errorHeaders }: Route.HeadersArgs) {
  return errorHeaders ?? PAGE_HEADERS;
}

/** Never indexed: a search landing on text its author replaced would pass it for the document. */
export function meta({ loaderData }: Route.MetaArgs) {
  return [
    {
      title: loaderData
        ? `${loaderData.page.title}, an earlier version | Open Specs`
        : "Not found | Open Specs",
    },
    { name: "robots", content: "noindex" },
  ];
}

const BUTTON =
  "rounded-sm border border-rule px-2 py-1 font-mono text-[0.6875rem] uppercase tracking-[0.14em] text-muted hover:border-muted hover:text-ink";

export default function SpecVersion({ loaderData }: Route.ComponentProps) {
  const { page } = loaderData;

  return (
    <Shell>
      <main>
        <article className="mx-auto max-w-5xl px-6 py-12 sm:py-16">
          <div className="mb-10 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-sm border border-dashed border-rule px-4 py-3">
            <p className="font-serif text-[0.9375rem] leading-snug text-muted">
              An earlier version, from <VersionTime at={page.revisedAt} />.
            </p>
            <div className="flex flex-wrap gap-2">
              <Link to={specPath(page)} className={BUTTON}>
                Current version
              </Link>
              <Link to={changesPath(page.npub, page.identifier, page.eventId)} className={BUTTON}>
                What changed since
              </Link>
              <Link to={historyPath(page.npub, page.identifier)} className={BUTTON}>
                All versions
              </Link>
            </div>
          </div>

          <h1 className="font-mono text-3xl font-medium leading-tight tracking-tight sm:text-4xl">
            {page.title}
          </h1>
          {!page.summaryIsDerived && page.summary !== "" && (
            <p className="mt-4 max-w-2xl font-serif text-lg leading-relaxed text-muted">
              {page.summary}
            </p>
          )}
          <div className="mt-5 max-w-2xl">
            <SpecTags status={page.status} kinds={page.kinds} topics={page.topics} linked />
          </div>

          <div
            className="doc mx-auto mt-10 max-w-[40rem]"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized by the same pipeline as a page
            dangerouslySetInnerHTML={{ __html: page.html }}
          />
        </article>
      </main>
    </Shell>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <ErrorPage error={error} />;
}
