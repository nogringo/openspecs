import { specPath, toNpub } from "@openspecs/nostr";
import { data, Link } from "react-router";
import { ErrorPage } from "~/components/error-page";
import { Shell } from "~/components/shell";
import { VersionTime } from "~/components/version-time";
import { countChanges, loadVersions } from "~/lib/history.server";
import { NOT_FOUND_HEADERS, PAGE_HEADERS } from "~/lib/http";
import { changesPath, versionPath } from "~/lib/paths";
import type { Route } from "./+types/spec-history";

export async function loader({ params }: Route.LoaderArgs) {
  const versions = await loadVersions(params.author, params.identifier);
  const current = versions?.[0];
  if (versions === null || current === undefined) {
    throw data({ missing: "document" }, { status: 404, headers: NOT_FOUND_HEADERS });
  }
  const changes = await countChanges(versions);
  return {
    title: current.title,
    npub: toNpub(current.pubkey),
    identifier: current.identifier,
    path: specPath(current),
    versions: versions.map((version, at) => ({
      id: version.event.id,
      at: version.createdAt,
      before: versions[at + 1]?.event.id ?? null,
      changes: changes[at] ?? null,
    })),
  };
}

export function headers({ errorHeaders }: Route.HeadersArgs) {
  return errorHeaders ?? PAGE_HEADERS;
}

/** Never indexed, like the pages it leads to: a search should find the document as it stands. */
export function meta({ loaderData }: Route.MetaArgs) {
  return [
    { title: loaderData ? `${loaderData.title}: versions | Open Specs` : "Not found | Open Specs" },
    { name: "robots", content: "noindex" },
  ];
}

const LINK = "underline decoration-rule underline-offset-2 hover:text-ink hover:decoration-current";

export default function SpecHistory({ loaderData }: Route.ComponentProps) {
  const { title, npub, identifier, path, versions } = loaderData;

  return (
    <Shell>
      <main className="mx-auto max-w-5xl px-6 py-12 sm:py-16">
        <p className="font-mono text-[0.6875rem] uppercase tracking-[0.18em] text-muted">
          Versions
        </p>
        <h1 className="mt-4 font-mono text-3xl font-medium leading-tight tracking-tight sm:text-4xl">
          <Link to={path} className="hover:underline hover:decoration-1 hover:underline-offset-4">
            {title}
          </Link>
        </h1>
        <p className="mt-4 max-w-2xl font-serif text-lg leading-relaxed text-muted">
          The ones this site has seen. There may have been others.
        </p>

        <ol className="mt-10 max-w-[40rem] border-t border-rule font-mono text-sm">
          {versions.map((version, at) => (
            <li
              key={version.id}
              className="flex flex-wrap items-baseline gap-x-6 gap-y-1 border-b border-rule py-3"
            >
              <Link
                to={at === 0 ? path : versionPath(npub, identifier, version.id)}
                className="hover:underline hover:decoration-1 hover:underline-offset-4"
              >
                <VersionTime at={version.at} />
              </Link>
              {at === 0 && <span className="text-xs text-muted">current</span>}
              {version.before !== null && (
                <span className="ml-auto text-xs text-muted">
                  {version.changes === 0 ? (
                    "same text"
                  ) : (
                    <Link
                      to={changesPath(npub, identifier, version.before, version.id)}
                      className={LINK}
                    >
                      changed {version.changes} {version.changes === 1 ? "passage" : "passages"}
                    </Link>
                  )}
                </span>
              )}
            </li>
          ))}
        </ol>
      </main>
    </Shell>
  );
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <ErrorPage error={error} />;
}
