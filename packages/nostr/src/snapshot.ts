import { verifyEvent } from "nostr-tools/pure";
import { type EventDraft, type NostrEvent, nostrEventSchema, tagValue } from "./event";

/**
 * A regular event preserving one version of a replaceable one in its `content`.
 * From `replaceable-event-snapshots`, published on Open Specs itself.
 */
export const SNAPSHOT_KIND = 1349;

/** Null for a kind relays keep anyway. A replaceable one has no `d`, and an empty identifier. */
export const coordinateOf = (event: NostrEvent): string | null => {
  const { kind, pubkey } = event;
  if (kind >= 30000 && kind < 40000) {
    return `${kind}:${pubkey}:${event.tags.find((tag) => tag[0] === "d")?.[1] ?? ""}`;
  }
  return kind === 0 || kind === 3 || (kind >= 10000 && kind < 20000) ? `${kind}:${pubkey}:` : null;
};

export const buildSnapshot = (event: NostrEvent): EventDraft => {
  const coordinate = coordinateOf(event);
  if (coordinate === null) throw new Error(`relays keep every event of kind ${event.kind}`);
  const { id, pubkey, created_at, kind, tags, content, sig } = event;
  return {
    kind: SNAPSHOT_KIND,
    content: JSON.stringify({ id, pubkey, created_at, kind, tags, content, sig }),
    tags: [
      ["e", id],
      ["k", String(kind)],
      ["p", pubkey],
      ["a", coordinate],
    ],
  };
};

export type Snapshot = { event: NostrEvent; coordinate: string };

/**
 * The version a snapshot preserves, or null when it proves none. Anyone writes
 * the tags, so one that disagrees with what it carries is discarded: believing
 * it would let a stranger file any event under somebody else's document.
 */
export const parseSnapshot = (snapshot: NostrEvent): Snapshot | null => {
  if (snapshot.kind !== SNAPSHOT_KIND) return null;

  let content: unknown;
  try {
    content = JSON.parse(snapshot.content);
  } catch {
    return null;
  }
  const parsed = nostrEventSchema.safeParse(content);
  if (!parsed.success) return null;

  const event = parsed.data;
  const coordinate = coordinateOf(event);
  if (
    coordinate === null ||
    tagValue(snapshot, "e") !== event.id ||
    tagValue(snapshot, "k") !== String(event.kind) ||
    tagValue(snapshot, "p") !== event.pubkey ||
    snapshot.tags.find((tag) => tag[0] === "a")?.[1] !== coordinate
  ) {
    return null;
  }
  return verifyEvent(event) ? { event, coordinate } : null;
};
