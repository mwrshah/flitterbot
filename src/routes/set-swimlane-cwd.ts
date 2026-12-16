import type http from "node:http";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { readJsonBody, requireBearer, sendJson } from "./_shared.ts";

type SetSwimlaneCwdRequest = {
  cwd?: string;
};

export async function handleSetSwimlaneCwdRoute(
  runtime: ControlSurfaceRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  swimlaneId: string,
): Promise<void> {
  if (!requireBearer(req, runtime.config.controlSurfaceToken)) {
    return sendJson(res, 401, { ok: false, error: "unauthorized" });
  }

  let body: SetSwimlaneCwdRequest;
  try {
    body = await readJsonBody<SetSwimlaneCwdRequest>(req);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return sendJson(res, 400, { ok: false, error: `invalid JSON body: ${message}` });
  }

  if (typeof body.cwd !== "string") {
    return sendJson(res, 400, { ok: false, error: "cwd is required" });
  }

  try {
    const result = await runtime.setSwimlaneCwd(swimlaneId, body.cwd);
    return sendJson(res, 200, { ok: true, id: swimlaneId, cwd: result.cwd });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    runtime.log(`set-swimlane-cwd failed swimlane=${swimlaneId} cwd=${body.cwd}: ${message}`);
    return sendJson(res, 400, { ok: false, error: message });
  }
}
