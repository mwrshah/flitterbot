import type http from "node:http";
import { moveSwimlane, SwimlaneOrderConflict } from "../blackboard/swimlanes.ts";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { readJsonBody, requireBearer, sendJson } from "./_shared.ts";

export async function handleMoveSwimlaneRoute(
  runtime: ControlSurfaceRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  swimlaneId: string,
): Promise<void> {
  if (!requireBearer(req, runtime.config.controlSurfaceToken)) {
    return sendJson(res, 401, { ok: false, error: "unauthorized" });
  }

  const body = await readJsonBody<{ beforeId?: unknown } | null>(req);
  if (!body || (body.beforeId !== null && typeof body.beforeId !== "string")) {
    return sendJson(res, 400, { ok: false, error: "beforeId must be a swimlane ID or null" });
  }
  const beforeId = typeof body.beforeId === "string" ? body.beforeId.trim() : null;
  if (body.beforeId !== null && !beforeId) {
    return sendJson(res, 400, { ok: false, error: "beforeId must not be empty" });
  }

  try {
    await runtime.swimlaneManager.withOperation({ swimlaneId }, async () => {
      moveSwimlane(runtime.blackboard, swimlaneId, beforeId);
    });
    runtime.wsHub.broadcast({
      type: "swimlanes_changed",
      reason: "reordered",
      swimlaneId,
    });
    return sendJson(res, 200, { ok: true, id: swimlaneId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const status = error instanceof SwimlaneOrderConflict ? error.status : 400;
    return sendJson(res, status, { ok: false, error: message });
  }
}
