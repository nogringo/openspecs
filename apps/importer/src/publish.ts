import { readFile } from "node:fs/promises";
import type { NostrEvent } from "@openspecs/nostr";
import type { SimplePool } from "nostr-tools/pool";
import { finalizeEvent } from "nostr-tools/pure";
import type { ImportedEvent } from "./document.ts";
import { secretFor } from "./keys.ts";
import { withoutPins } from "./links.ts";
import type { Corpus } from "./manifest.ts";
import {
  type Held,
  heldByRelay,
  newestByIdentifier,
  publishEvent,
  type RelayResult,
} from "./relays.ts";

export type Planned = {
  identifier: string;
  event: ImportedEvent;
  /** What the relays hold at this coordinate, and null where they hold nothing. */
  live: NostrEvent | null;
};

/** A document already signed, and the relays that lack it. */
export type Copy = { identifier: string; event: NostrEvent; relays: string[] };

export type Plan = {
  corpus: Corpus;
  send: Planned[];
  copy: Copy[];
  unchanged: number;
};

/**
 * Every link is pinned to the head of the repository, which moves when any file
 * does. A change to the document itself still shows, in the hash its `x` tag holds.
 */
const sameDocument = (corpus: Corpus, draft: ImportedEvent, live: NostrEvent): boolean => {
  const said = ({ content, tags }: Pick<NostrEvent, "content" | "tags">) =>
    withoutPins(corpus.repo, JSON.stringify([content, tags]));
  return said(draft) === said(live);
};

/**
 * A revision has to outrank the one it replaces, and a relay keeps the older of
 * two events sharing a timestamp. So a document whose commit is older than what
 * was published from it, which is any document changed in the manifest rather
 * than in git, is stamped one second past the revision it replaces.
 */
export const stampOf = (draft: ImportedEvent, live: NostrEvent | null): number =>
  live !== null && draft.created_at <= live.created_at ? live.created_at + 1 : draft.created_at;

export const planCorpus = (
  corpus: Corpus,
  drafts: ImportedEvent[],
  held: Map<string, Held>,
): Plan => {
  const live = newestByIdentifier([...held.values()].flatMap((events) => [...events.values()]));
  const send: Planned[] = [];
  const copy: Copy[] = [];
  let unchanged = 0;

  for (const event of drafts) {
    const identifier = event.tags.find((tag) => tag[0] === "d")?.[1] ?? "";
    const current = live.get(identifier) ?? null;
    if (current === null || !sameDocument(corpus, event, current)) {
      send.push({ identifier, event, live: current });
      continue;
    }
    const lacking = [...held].flatMap(([relay, events]) =>
      events.get(identifier)?.id === current.id ? [] : [relay],
    );
    if (lacking.length === 0) unchanged++;
    else copy.push({ identifier, event: current, relays: lacking });
  }

  return { corpus, send, copy, unchanged };
};

export const readEvents = async (dir: string, corpus: Corpus): Promise<ImportedEvent[]> =>
  Promise.all(
    corpus.specs.map(async (spec) =>
      JSON.parse(await readFile(`${dir}/${corpus.name}/${spec.d}.json`, "utf8")),
    ),
  );

export type SendOptions = {
  relays: string[];
  secret: Uint8Array;
  pool?: SimplePool;
  onSent?: (identifier: string, results: RelayResult[]) => void;
};

export const sendPlan = async (
  plan: Plan,
  { relays, secret, pool, onSent }: SendOptions,
): Promise<Map<string, RelayResult[]>> => {
  const sent = new Map<string, RelayResult[]>();

  for (const planned of plan.send) {
    const signed = finalizeEvent(
      {
        kind: planned.event.kind,
        created_at: stampOf(planned.event, planned.live),
        tags: planned.event.tags,
        content: planned.event.content,
      },
      secret,
    );
    const results = await publishEvent(signed, relays, pool);
    sent.set(planned.identifier, results);
    onSent?.(planned.identifier, results);
  }

  // Copied as it was signed, so every relay holds the same event.
  for (const { identifier, event, relays: lacking } of plan.copy) {
    const results = await publishEvent(event, lacking, pool);
    sent.set(identifier, results);
    onSent?.(identifier, results);
  }

  return sent;
};

export type PublishOptions = {
  corpora: Corpus[];
  events: string;
  relays: string[];
  confirmed: boolean;
  env?: NodeJS.ProcessEnv;
  pool?: SimplePool;
};

/**
 * Reads what `build` wrote, signs what no relay holds, and copies what only some
 * of them lack. A run that changes nothing sends nothing, which is what makes
 * running it twice safe and what a second run is for.
 *
 * Every key is resolved before the first event is sent. A corpus whose key is
 * missing must not be discovered halfway through publishing another one.
 */
export const publishEvents = async ({
  corpora,
  events,
  relays,
  confirmed,
  env,
  pool,
}: PublishOptions): Promise<void> => {
  // A plan needs no key, and asking for one to print what would be sent would
  // make the dry run the harder of the two things to do. Confirming resolves
  // every key before the first event goes out, so a corpus whose key is missing
  // is still not discovered halfway through publishing another one.
  const secrets = confirmed
    ? new Map(corpora.map((corpus) => [corpus.name, secretFor(corpus, env)]))
    : new Map<string, Uint8Array>();

  for (const corpus of corpora) {
    const drafts = await readEvents(events, corpus);
    const plan = planCorpus(corpus, drafts, await heldByRelay(corpus.pubkey, relays, pool));
    const fresh = plan.send.filter((planned) => planned.live === null).length;

    console.log(
      `${corpus.name}\t${plan.send.length} to send (${fresh} new, ${plan.send.length - fresh} revised), ` +
        `${plan.copy.length} to copy, ${plan.unchanged} already published`,
    );
    for (const relay of relays) {
      const lacking = plan.copy.filter((copy) => copy.relays.includes(relay)).length;
      if (lacking > 0) console.log(`\t${lacking} to copy to ${relay}`);
    }

    const total = plan.send.length + plan.copy.length;
    if (!confirmed || total === 0) continue;

    const secret = secrets.get(corpus.name);
    if (secret === undefined) throw new Error(`no key resolved for ${corpus.name}`);

    let refused = 0;
    await sendPlan(plan, {
      relays,
      secret,
      pool,
      onSent: (identifier, results) => {
        const failed = results.filter((result) => !result.accepted);
        if (failed.length === 0) return;
        refused++;
        for (const result of failed) {
          console.log(`\t${identifier}\t${result.relay}\t${result.message}`);
        }
      },
    });
    console.log(`\t${total - refused} of ${total} accepted everywhere`);
  }

  if (!confirmed) console.log("\nnothing was sent, pass --yes to publish this plan");
};
