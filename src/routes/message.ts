import type http from "node:http";
import { getDefaultSwimlane } from "../blackboard/swimlanes.ts";
import { classifyMessage } from "../classifier/classify.ts";
import type {
  MessageMetadata,
  MessageRequest,
  MessageResponse,
  MessageSource,
  SwimlaneRoutingMeta,
} from "../contracts/index.ts";
import type { ControlSurfaceRuntime } from "../runtime.ts";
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
  if (!body.text || typeof body.text !== "string") {
    return sendJson(res, 400, { ok: false, error: "text is required" });
  }

  const source = normalizeSource(body.source);
  const formatted = formatInboundMessage(body.text, source, body.metadata);

  let swimlaneMeta: SwimlaneRoutingMeta = {};
  if (!body.targetSwimlaneId) {
    try {
      const classification = await routeMessage(runtime, body.text, source, body.metadata);
      if (classification) swimlaneMeta = classification.metadata;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      runtime.log(`router: failed — ${message}`);
      return sendJson(res, 500, { ok: false, error: message });
    }
  }

  runtime.enqueue({
    text: formatted,
    source,
    metadata: { ...body.metadata, ...swimlaneMeta },
    targetSwimlaneId: body.targetSwimlaneId,
    images: Array.isArray(body.images) ? body.images : undefined,
  });

  const response: MessageResponse = { ok: true };
  return sendJson(res, 200, response);
}

async function routeMessage(
  runtime: ControlSurfaceRuntime,
  rawText: string,
  source: MessageSource,
  metadata?: MessageMetadata,
): Promise<{ metadata: SwimlaneRoutingMeta } | null> {
  let ownerUser: string | undefined;
  let fallback: SwimlaneRoutingMeta = { router_action: "default" };
  let defaultSwimlaneId = runtime.swimlaneManager.getDefault()?.swimlaneId;

  if (source === "whatsapp") {
    const whatsappUserId =
      typeof metadata?.whatsapp_user_id === "string" ? metadata.whatsapp_user_id.trim() : "";
    if (!whatsappUserId) {
      throw new Error("WhatsApp message accepted without whatsapp_user_id metadata");
    }

    const whatsappConfig = await loadWhatsAppConfig();
    ownerUser = whatsappUserId;

    if (whatsappConfig.defaultUser !== whatsappUserId) {
      const userDefaultSwimlane = getDefaultSwimlane(runtime.blackboard, whatsappUserId);
      if (!userDefaultSwimlane) {
        throw new Error(`Missing open default swimlane for WhatsApp user: ${whatsappUserId}`);
      }
      fallback = {
        router_action: "matched",
        swimlane_id: userDefaultSwimlane.id,
        swimlane_name: userDefaultSwimlane.name,
      };
      defaultSwimlaneId = userDefaultSwimlane.id;
    }
  }

  try {
    const result = await classifyMessage(
      rawText,
      runtime.blackboard,
      await runtime.resolveModelRuntime(),
      runtime.config,
      defaultSwimlaneId,
      ownerUser,
    );
    if (result.swimlane) {
      runtime.log(
        `router: matched swimlane "${result.swimlane.name}" (${result.swimlane.id.slice(0, 8)})`,
      );
      return {
        metadata: {
          router_action: "matched",
          swimlane_id: result.swimlane.id,
          swimlane_name: result.swimlane.name,
        },
      };
    }
    runtime.log("router: no swimlane match, routing to fallback");
    return { metadata: fallback };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("[router] classification failed:", msg);
    runtime.log(`router: classification failed — ${msg}`);
    return { metadata: fallback };
  }
}

function normalizeSource(source?: string): MessageSource {
  switch (source) {
    case "whatsapp":
      return source;
    default:
      return "web";
  }
}

function formatInboundMessage(
  text: string,
  _source: MessageSource,
  _metadata?: MessageMetadata,
): string {
  return text;
}
