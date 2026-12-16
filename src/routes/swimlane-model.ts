import type http from "node:http";
import { isThinkingLevel } from "../config/schema.ts";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { readJsonBody, requireBearer, sendJson } from "./_shared.ts";

export async function handleSwimlaneModelRoute(
  runtime: ControlSurfaceRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  swimlaneId: string,
) {
  if (!requireBearer(req, runtime.config.controlSurfaceToken)) {
    return sendJson(res, 401, { ok: false, error: "unauthorized" });
  }

  const body = await readJsonBody<{ id?: unknown; level?: unknown } | null>(req);
  const modelId = typeof body?.id === "string" ? body.id.trim() : "";
  try {
    if (modelId && body?.level === undefined) {
      runtime.requestSwimlaneModelChange(swimlaneId, { modelId });
    } else if (body && body.id === undefined && isThinkingLevel(body.level)) {
      runtime.requestSwimlaneModelChange(swimlaneId, { thinkingLevel: body.level });
    } else {
      return sendJson(res, 400, {
        ok: false,
        error: "Provide exactly one of id (model ID) or level (thinking level)",
      });
    }
    return sendJson(res, 202, { ok: true, queued: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = /not found/i.test(message) ? 404 : 400;
    return sendJson(res, status, { ok: false, error: message });
  }
}
