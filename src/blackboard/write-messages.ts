import crypto from "node:crypto";
import type {
  MessageMetadata,
  MessageRow,
  UnifiedMessageDirection,
  UnifiedMessageSource,
} from "../contracts/index.ts";
import type { BlackboardDatabase } from "./db.ts";

export type InsertMessageInput = {
  id?: string;
  source: UnifiedMessageSource;
  direction: UnifiedMessageDirection;
  content: string;
  sender?: string | null;
  swimlaneId?: string | null;
  metadata?: MessageMetadata | null;
  createdAt?: string;
};

export function insertMessage(db: BlackboardDatabase, input: InsertMessageInput): MessageRow {
  const id = input.id ?? crypto.randomUUID();
  const createdAt = input.createdAt ?? new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  db.prepare(
    `INSERT INTO messages (id, source, direction, content, sender, swimlane_id, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.source,
    input.direction,
    input.content,
    input.sender ?? null,
    input.swimlaneId ?? null,
    input.metadata ? JSON.stringify(input.metadata) : null,
    createdAt,
  );
  return db.get<MessageRow>("SELECT * FROM messages WHERE id = ?", id)!;
}
