import type { MessageMetadata, MessageRow, UnifiedMessageSource } from "../contracts/index.ts";
import type { BlackboardDatabase } from "./db.ts";
import { type InsertMessageInput, insertMessage as writeMessage } from "./write-messages.ts";

export function insertMessage(db: BlackboardDatabase, input: InsertMessageInput): MessageRow {
  return writeMessage(db, input);
}

export function persistInboundMessage(
  db: BlackboardDatabase,
  input: {
    id?: string;
    source: UnifiedMessageSource;
    content: string;
    sender?: string;
    swimlaneId?: string | null;
    metadata?: MessageMetadata;
  },
): MessageRow {
  return writeMessage(db, { ...input, direction: "inbound" });
}

export function persistOutboundMessage(
  db: BlackboardDatabase,
  input: {
    id?: string;
    source: UnifiedMessageSource;
    content: string;
    swimlaneId?: string | null;
    metadata?: MessageMetadata;
  },
): MessageRow {
  return writeMessage(db, { ...input, direction: "outbound", sender: "pi" });
}

export function getRecentMessages(db: BlackboardDatabase, limit = 50): MessageRow[] {
  return db.all<MessageRow>(
    "SELECT * FROM messages ORDER BY created_at DESC, id DESC LIMIT ?",
    limit,
  );
}

export function getMessagesBySource(
  db: BlackboardDatabase,
  source: UnifiedMessageSource,
  limit = 50,
): MessageRow[] {
  return db.all<MessageRow>(
    "SELECT * FROM messages WHERE source = ? ORDER BY created_at DESC, id DESC LIMIT ?",
    source,
    limit,
  );
}

export function getMessagesBySwimlane(
  db: BlackboardDatabase,
  swimlaneId: string,
  limit = 100,
): MessageRow[] {
  return db.all<MessageRow>(
    "SELECT * FROM messages WHERE swimlane_id = ? ORDER BY created_at ASC, id ASC LIMIT ?",
    swimlaneId,
    limit,
  );
}

export type ConversationSnippet = {
  swimlane_id: string;
  swimlane_name: string;
  content: string;
  source: string;
  created_at: string;
  direction: "inbound" | "outbound";
  sender: string | null;
};

export type DefaultConversationSnippet = Omit<ConversationSnippet, "swimlane_id" | "swimlane_name">;

export function getRecentDefaultMessages(
  db: BlackboardDatabase,
  swimlaneId: string,
  admittedIds: string[],
  currentId: string,
  after?: string,
): Pick<MessageRow, "content" | "created_at">[] {
  return db
    .all<Pick<MessageRow, "content" | "created_at">>(
      `SELECT m.content, m.created_at FROM json_each(?) AS admitted
     JOIN messages m ON m.id = admitted.value
     JOIN messages current ON current.id = ? AND current.swimlane_id = m.swimlane_id
     WHERE m.swimlane_id = ? AND m.direction = 'inbound' AND m.sender = 'user'
       AND m.source = current.source AND (m.source = 'web' OR (m.source = 'whatsapp'
         AND json_extract(m.metadata, '$.whatsapp_user_id') IS json_extract(current.metadata, '$.whatsapp_user_id')
         AND json_extract(m.metadata, '$.remote_jid') IS json_extract(current.metadata, '$.remote_jid')))
       AND (? IS NULL OR datetime(m.created_at) > datetime(?))
     ORDER BY admitted.key DESC LIMIT 10`,
      JSON.stringify(admittedIds),
      currentId,
      swimlaneId,
      after ?? null,
      after ?? null,
    )
    .reverse();
}

export function getRecentDefaultConversation(
  db: BlackboardDatabase,
  swimlaneId: string,
  limit = 10,
  after?: string,
): DefaultConversationSnippet[] {
  const afterClause = after ? "AND datetime(created_at) > datetime(?)" : "";
  const params: Array<string | number> = [swimlaneId];
  if (after) params.push(after);
  params.push(limit);
  return db.all<DefaultConversationSnippet>(
    `SELECT content, source, created_at, direction, sender FROM messages
     WHERE swimlane_id = ? ${afterClause}
       AND ((source IN ('web', 'whatsapp') AND direction = 'inbound' AND sender = 'user')
            OR (source = 'swimlane_outbound' AND direction = 'outbound'))
     ORDER BY created_at DESC, id DESC LIMIT ?`,
    ...params,
  );
}

export function getInputSurfaceHistory(
  db: BlackboardDatabase,
  swimlaneIds: string[],
): (MessageRow & { swimlane_name: string | null })[] {
  if (swimlaneIds.length === 0) return [];
  const placeholders = swimlaneIds.map(() => "?").join(", ");
  return db.all<MessageRow & { swimlane_name: string | null }>(
    `SELECT m.*, w.name AS swimlane_name
     FROM messages m LEFT JOIN swimlanes w ON w.id = m.swimlane_id
     WHERE ((m.source IN ('web', 'whatsapp') AND m.direction = 'inbound')
            OR (m.source = 'swimlane_outbound' AND m.direction = 'outbound'))
       AND m.swimlane_id IN (${placeholders})
     ORDER BY m.created_at ASC, m.id ASC`,
    ...swimlaneIds,
  );
}

export function getRecentConversationBySwimlane(
  db: BlackboardDatabase,
  maxPerSwimlane: number,
  userId?: string | null,
): Map<string, ConversationSnippet[]> {
  const ownerClause = userId === undefined ? "" : "AND w.user_id IS ?";
  const params: Array<string | number | null> = [];
  if (userId !== undefined) params.push(userId);
  params.push(maxPerSwimlane);
  const rows = db.all<ConversationSnippet>(
    `SELECT swimlane_id, swimlane_name, content, source, created_at, direction, sender
     FROM (
       SELECT m.swimlane_id, w.name AS swimlane_name, m.content, m.source, m.created_at,
              m.direction, m.sender,
              ROW_NUMBER() OVER (PARTITION BY m.swimlane_id ORDER BY m.created_at DESC, m.id DESC) AS rn
       FROM messages m JOIN swimlanes w ON w.id = m.swimlane_id
         AND w.status != 'closed' AND w.type = 'orchestrator' ${ownerClause}
       WHERE (m.source IN ('web', 'whatsapp') AND m.direction = 'inbound' AND m.sender = 'user')
          OR (m.source = 'swimlane_outbound' AND m.direction = 'outbound')
     ) WHERE rn <= ? ORDER BY swimlane_id, created_at DESC`,
    ...params,
  );
  const grouped = new Map<string, ConversationSnippet[]>();
  for (const row of rows) {
    const snippets = grouped.get(row.swimlane_id) ?? [];
    snippets.push(row);
    grouped.set(row.swimlane_id, snippets);
  }
  return grouped;
}
