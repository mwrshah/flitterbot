import type http from "node:http";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { readJsonBody, requireBearer, sendJson } from "./_shared.ts";

type ForkBody = {
  entryId?: unknown;
};

export async function handleForkSwimlaneRoute(
  runtime: ControlSurfaceRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  swimlaneId: string,
): Promise<void> {
  if (!requireBearer(req, runtime.config.controlSurfaceToken)) {
    return sendJson(res, 401, { ok: false, error: "unauthorized" });
  }

  let body: ForkBody;
  try {
    body = await readJsonBody<ForkBody>(req);
  } catch (err) {
    return sendJson(res, 400, {
      ok: false,
      error: err instanceof Error ? err.message : "Invalid JSON body",
    });
  }

  const entryId =
    typeof body.entryId === "string" && body.entryId.trim() ? body.entryId : undefined;

  try {
    const result = await runtime.forkSwimlane(swimlaneId, entryId);
    return sendJson(res, 200, {
      ok: true,
      id: result.id,
      name: result.name,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = /not found/i.test(message) ? 404 : 400;
    return sendJson(res, status, { ok: false, error: message });
  }
}
