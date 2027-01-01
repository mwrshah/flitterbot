import {
  type Contact,
  isJidGroup,
  jidNormalizedUser,
  proto,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import type { BlackboardDatabase } from "../blackboard/db.ts";
import { loadConfig } from "../config/load-config.ts";
import { isAuthorizedWhatsAppJid, type WhatsAppConfig } from "./config.ts";
import { downloadImage } from "./image.ts";

function extractReply(message: WAMessage) {
  const { id } = message.key;
  if (!id?.trim()) return;
  let content = message.message;
  let hdParentId: string | undefined;
  for (let depth = 0; content; depth++) {
    if (
      depth > 5 ||
      content.viewOnceMessage ||
      content.viewOnceMessageV2 ||
      content.viewOnceMessageV2Extension ||
      content.imageMessage?.viewOnce
    )
      return;
    const association = content.messageContextInfo?.messageAssociation;
    if (
      association?.associationType === proto.MessageAssociation.AssociationType.HD_IMAGE_DUAL_UPLOAD
    ) {
      hdParentId = association.parentMessageKey?.id?.trim();
    }
    const wrapped =
      content.ephemeralMessage ??
      content.documentWithCaptionMessage ??
      content.associatedChildMessage ??
      content.editedMessage;
    if (!wrapped) break;
    content = wrapped.message;
  }
  if (content?.conversation) return { id, body: content.conversation.trim() };
  const text = content?.extendedTextMessage;
  const document = content?.documentMessage;
  const media = content?.imageMessage ?? content?.videoMessage ?? document;
  const body = (text ? text.text : media?.caption)?.trim() ?? "";
  const isDocument = media === document && document?.mimetype?.startsWith("image/");
  const image = text ? undefined : isDocument ? document : content?.imageMessage;
  const context = (text ?? media)?.contextInfo;
  const quotedWaMessageId =
    context?.remoteJid && context.remoteJid !== message.key.remoteJid
      ? undefined
      : context?.stanzaId || undefined;
  const isReply = Boolean(context?.quotedMessage || context?.stanzaId);
  const messageId = content?.imageMessage && hdParentId ? hdParentId : id;
  return { id: messageId, body, quotedWaMessageId, image, isDocument, isReply };
}

export class WhatsAppReceiver {
  private readonly forwarding = new Set<string>();

  async receive(
    db: BlackboardDatabase,
    message: WAMessage,
    config: WhatsAppConfig,
    self?: Contact,
    refresh?: WASocket["updateMediaMessage"],
  ): Promise<boolean> {
    const { fromMe, participant } = message.key;
    let remoteJid = message.key.remoteJid;
    if (!remoteJid) return false;
    if (fromMe) {
      const selfJids = [self?.id, self?.lid, self?.phoneNumber].flatMap((jid) =>
        jid ? [jidNormalizedUser(jid)] : [],
      );
      if (!selfJids.includes(remoteJid)) return false;
      const paired = config.pairingPhoneNumber && `${config.pairingPhoneNumber}@s.whatsapp.net`;
      if (paired && selfJids.includes(paired)) remoteJid = paired;
    }
    if (!isAuthorizedWhatsAppJid(config, remoteJid)) return false;
    if (isJidGroup(remoteJid) && (!participant || !isAuthorizedWhatsAppJid(config, participant)))
      return false;
    const reply = extractReply(message);
    if (!reply?.body && !reply?.image) return false;
    const { id, body, quotedWaMessageId, image, isDocument } = reply;
    const key = JSON.stringify([remoteJid, id]);
    if (this.forwarding.has(key)) return false;
    if (
      db.get(
        "SELECT 1 FROM whatsapp_messages WHERE remote_jid = ? AND wa_message_id = ?",
        remoteJid,
        id,
      )
    )
      return true;
    this.forwarding.add(key);
    try {
      const images = image
        ? [await downloadImage(message, image, isDocument ? "document" : "image", refresh)]
        : undefined;
      const { controlSurfacePort, controlSurfaceToken } = await loadConfig();
      const response = await fetch(`http://127.0.0.1:${controlSurfacePort}/message`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${controlSurfaceToken}`,
        },
        body: JSON.stringify({
          text: body,
          images,
          source: "whatsapp",
          metadata: {
            wa_message_id: id,
            quoted_wa_message_id: quotedWaMessageId,
            is_reply: reply.isReply,
            remote_jid: remoteJid,
          },
        }),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`WhatsApp admission failed: HTTP ${response.status}`);
      return true;
    } finally {
      this.forwarding.delete(key);
    }
  }
}
