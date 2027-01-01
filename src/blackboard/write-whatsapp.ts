import type { WhatsAppMessageRow } from "../contracts/index.ts";
import type { BlackboardDatabase } from "./db.ts";

export function admitWhatsAppMessage(
  db: BlackboardDatabase,
  remoteJid: string,
  waMessageId: string,
  text: string,
  enqueue: () => void,
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    const claim = db
      .prepare(`INSERT INTO whatsapp_messages
        (direction, remote_jid, wa_message_id, body, status, processed_at)
      SELECT 'inbound', ?, ?, ?, 'delivered', datetime('now')
      WHERE NOT EXISTS (SELECT 1 FROM whatsapp_messages WHERE remote_jid = ? AND wa_message_id = ?)`)
      .run(remoteJid, waMessageId, text, remoteJid, waMessageId);
    if (claim.changes) enqueue();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function reserveWhatsAppDelivery(
  db: BlackboardDatabase,
  input: {
    remoteJid: string;
    waMessageId: string;
    body: string;
    contextRef?: string;
    assistantMessageId?: string;
  },
) {
  const row = db.get<WhatsAppMessageRow>(
    `INSERT INTO whatsapp_messages
      (direction, remote_jid, wa_message_id, body, context_ref, assistant_message_id)
    VALUES ('outbound', ?, ?, ?, ?, ?)
    ON CONFLICT(assistant_message_id, remote_jid) WHERE assistant_message_id IS NOT NULL
    DO NOTHING RETURNING *`,
    input.remoteJid,
    input.waMessageId,
    input.body,
    input.contextRef ?? null,
    input.assistantMessageId ?? null,
  );
  if (row) return { row, reserved: true };
  const existing = db.get<WhatsAppMessageRow>(
    "SELECT * FROM whatsapp_messages WHERE assistant_message_id = ? AND remote_jid = ?",
    input.assistantMessageId,
    input.remoteJid,
  );
  if (!existing) throw new Error("WhatsApp delivery reservation missing");
  return { row: existing, reserved: false };
}

export function markWhatsAppMessageSent(
  db: BlackboardDatabase,
  rowId: number,
  waMessageId: string,
): void {
  db.run(
    `UPDATE whatsapp_messages SET wa_message_id = ?, status = 'sent'
    WHERE id = ? AND status = 'pending'`,
    waMessageId,
    rowId,
  );
}

export function markWhatsAppMessageDelivered(
  db: BlackboardDatabase,
  waMessageId: string,
  remoteJid: string,
): void {
  db.run(
    `UPDATE whatsapp_messages SET status = 'delivered', error_message = NULL
    WHERE wa_message_id = ? AND remote_jid = ? AND direction = 'outbound' AND status != 'delivered'`,
    waMessageId,
    remoteJid,
  );
}

export function markWhatsAppMessageFailed(
  db: BlackboardDatabase,
  rowId: number,
  errorMessage: string,
): void {
  db.run(
    `UPDATE whatsapp_messages SET status = 'failed', error_message = ?
    WHERE id = ? AND status = 'pending'`,
    errorMessage,
    rowId,
  );
}
