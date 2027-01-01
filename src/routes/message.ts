import type http from "node:http";
import { resolveWhatsAppReply } from "../blackboard/query-whatsapp.ts";
import { admitWhatsAppMessage } from "../blackboard/write-whatsapp.ts";
import type { MessageRequest } from "../contracts/index.ts";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { isAuthorizedWhatsAppJid } from "../whatsapp/config.ts";
import { loadWhatsAppConfig } from "../whatsapp/load-config.ts";
import { readJsonBody, requireBearer, sendJson } from "./_shared.ts";

export async function handleMessageRoute(
  runtime: ControlSurfaceRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
) {
  if (!requireBearer(req, runtime.config.controlSurfaceToken)) {
    return sendJson(res, 401, { ok: false, error: "unauthorized" });
  }
  const body = await readJsonBody<MessageRequest>(req);
  const images = Array.isArray(body.images) && body.images.length ? body.images : undefined;
  if (
    images?.some(
      (image) =>
        typeof image?.data !== "string" ||
        !image.data ||
        typeof image.mimeType !== "string" ||
        !image.mimeType.startsWith("image/"),
    )
  ) {
    return sendJson(res, 400, { ok: false, error: "Invalid image attachment" });
  }
  const text = body.text ?? "";
  if (typeof text !== "string" || (!text.trim() && !images)) {
    return sendJson(res, 400, { ok: false, error: "text or image is required" });
  }
  try {
    if (body.source === "whatsapp") {
      const { remote_jid, wa_message_id, quoted_wa_message_id } = body.metadata ?? {};
      if (
        body.targetSwimlaneId ||
        typeof remote_jid !== "string" ||
        !remote_jid ||
        typeof wa_message_id !== "string" ||
        !wa_message_id.trim()
      ) {
        return sendJson(res, 400, { ok: false, error: "Invalid WhatsApp envelope" });
      }
      if (!isAuthorizedWhatsAppJid(await loadWhatsAppConfig(), remote_jid))
        return sendJson(res, 403, { ok: false, error: "Unauthorized WhatsApp chat" });
      const db = runtime.blackboard;
      const reply =
        typeof quoted_wa_message_id === "string" && quoted_wa_message_id.trim()
          ? resolveWhatsAppReply(db, remote_jid, quoted_wa_message_id)
          : undefined;
      const exact = runtime.availableSwimlane(reply?.swimlane_id);
      const targetId =
        exact?.id ??
        (
          await runtime.classifyTarget(
            text,
            images,
            body.metadata?.is_reply === true || Boolean(quoted_wa_message_id),
          )
        ).swimlane_id;
      admitWhatsAppMessage(db, remote_jid, wa_message_id, text, () => {
        const target =
          runtime.availableSwimlane(targetId) ??
          runtime.availableSwimlane(runtime.swimlaneManager.getDefault()?.swimlaneId);
        if (!target) throw new Error("No available swimlane");
        runtime.enqueue({
          source: "whatsapp",
          text,
          images,
          targetSwimlaneId: target.id,
          metadata: {
            remote_jid,
            wa_message_id,
            router_action: target.type === "default" ? "default" : "matched",
            reply_to_message_id: exact && target.id === exact.id ? reply?.message_id : undefined,
          },
        });
      });
    } else {
      const route = body.targetSwimlaneId ? {} : await runtime.classifyTarget(text, images);
      runtime.enqueue({
        source: "web",
        text,
        targetSwimlaneId: body.targetSwimlaneId,
        metadata: { ...body.metadata, ...route },
        images,
      });
    }
    return sendJson(res, 200, { ok: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    runtime.log(`router: failed — ${message}`);
    return sendJson(res, 500, { ok: false, error: message });
  }
}
