import { diffMarkdown, KINSHIP_FLOOR, type MarkdownDiff } from "@openspecs/markdown";
import type { NostrEvent } from "@openspecs/nostr";
import { createLoadCache } from "./cache.server";
import { mentionResolver } from "./mention";

export { KINSHIP_FLOOR };

/**
 * Keyed on the two revisions, so a diff is computed once per pair however many
 * readers open it, and a republished document makes a new key by itself.
 */
const diffs = createLoadCache<MarkdownDiff>({ max: 100, ttlMs: 60 * 60 * 1000 });

export const loadDiff = (base: NostrEvent, other: NostrEvent): Promise<MarkdownDiff> =>
  diffs.get(`${base.id}:${other.id}`, async () =>
    diffMarkdown(base.content, other.content, { mention: mentionResolver({}) }),
  );
