import type { NostrEvent } from "@openspecs/nostr";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from "drizzle-orm/pg-core";

/**
 * Every event this server has read off a relay, kept as the relay served it so
 * its signature still checks. The other columns are only what a filter matches.
 */
export const events = pgTable(
  "events",
  {
    id: text("id").primaryKey(),
    pubkey: text("pubkey").notNull(),
    kind: integer("kind").notNull(),
    // Anyone picks this number, so nothing holds it under the 2038 an `integer` ends at.
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    /** The address beside the kind and key: empty for a replaceable event, null for a regular one. */
    d: text("d"),
    /** `e:<id>`, `a:<coordinate>`, and so on: the tags NIP-01 lets a filter match. */
    tags: text("tags").array().notNull(),
    event: jsonb("event").$type<NostrEvent>().notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    /** Sent to this server's own relay before any read brought it: what its cleanup may remove. */
    writtenHere: boolean("written_here").notNull().default(false),
  },
  (table) => [
    index("events_kind_created_at").on(table.kind, table.createdAt),
    index("events_address").on(table.pubkey, table.kind, table.d),
    index("events_tags").using("gin", table.tags),
  ],
);
