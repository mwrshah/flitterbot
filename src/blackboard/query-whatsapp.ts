import type { PendingActionRow } from "../contracts/index.ts";
import type { BlackboardDatabase } from "./db.ts";

export function resolveWhatsAppReply(
  db: Pick<BlackboardDatabase, "prepare">,
  remoteJid: string,
  stanzaId: string,
) {
  return db
    .prepare(`
    SELECT m.swimlane_id, m.id AS message_id
    FROM whatsapp_messages w JOIN messages m ON m.id = w.assistant_message_id
    WHERE w.id = (
      SELECT min(id) FROM whatsapp_messages WHERE remote_jid = ? AND wa_message_id = ?
      HAVING count(*) = 1
    ) AND w.direction = 'outbound' AND w.status IN ('sent', 'delivered')
      AND m.direction = 'outbound' AND m.source = 'swimlane_outbound' AND m.sender = 'pi'
      AND m.swimlane_id IS NOT NULL
  `)
    .get(remoteJid, stanzaId) as { swimlane_id: string; message_id: string } | undefined;
}

export function getPendingActionByContextRef(db: BlackboardDatabase, contextRef: string) {
  return db.get<PendingActionRow>(
    `SELECT * FROM pending_actions
    WHERE context_ref = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`,
    contextRef,
  );
}
