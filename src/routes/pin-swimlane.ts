import type http from "node:http";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { readJsonBody, requireBearer, sendJson } from "./_shared.ts";

export async function handlePinSwimlaneRoute(
  runtime: ControlSurfaceRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  swimlaneId: string,
): Promise<void> {
  if (!requireBearer(req, runtime.config.controlSurfaceToken)) {
    return sendJson(res, 401, { ok: false, error: "unauthorized" });
  }

  try {
    const body = await readJsonBody<{ pinned: unknown }>(req);
    if (typeof body.pinned !== "boolean") {
      return sendJson(res, 400, { ok: false, error: "pinned must be a boolean" });
    }
    const result = await runtime.setSwimlanePinned(swimlaneId, body.pinned);
    return sendJson(res, 200, { ok: true, id: result.id, pinned: result.pinned });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return sendJson(res, 400, { ok: false, error: message });
  }
}
