import type http from "node:http";
import path from "node:path";
import type { CreateSwimlaneRequest } from "../contracts/control-surface-api.ts";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { stripSwimlaneNamePrefix } from "../swimlanes/strip-name-prefix.ts";
import { readJsonBody, requireBearer, sendJson } from "./_shared.ts";

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export async function handleCreateSwimlaneRoute(
  runtime: ControlSurfaceRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  if (!requireBearer(req, runtime.config.controlSurfaceToken)) {
    return sendJson(res, 401, { ok: false, error: "unauthorized" });
  }

  let parsed: unknown;
  try {
    parsed = await readJsonBody(req);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return sendJson(res, 400, { ok: false, error: `invalid JSON body: ${message}` });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return sendJson(res, 400, { ok: false, error: "request body must be a JSON object" });
  }

  const body = parsed as Record<string, unknown>;
  const sourceSwimlaneId = text(body.sourceSwimlaneId);
  if (body.sourceSwimlaneId !== undefined && !sourceSwimlaneId) {
    return sendJson(res, 400, { ok: false, error: "sourceSwimlaneId must be a nonempty string" });
  }
  if (
    (body.name !== undefined && typeof body.name !== "string") ||
    (body.cwd !== undefined && typeof body.cwd !== "string")
  ) {
    return sendJson(res, 400, { ok: false, error: "name and cwd must be strings" });
  }

  const name = body.name === undefined ? undefined : stripSwimlaneNamePrefix(text(body.name));
  const rawCwd = body.cwd === undefined ? undefined : text(body.cwd);
  const cwd = sourceSwimlaneId ? rawCwd?.replace(/^@(?=\/)/, "") : rawCwd;
  const message = text(body.message);
  if (body.message !== undefined && (!name || !cwd || !message || !sourceSwimlaneId)) {
    return sendJson(res, 400, {
      ok: false,
      error: "name, cwd, message, and sourceSwimlaneId are required launch strings",
    });
  }
  if (sourceSwimlaneId && cwd !== undefined && !path.isAbsolute(cwd)) {
    return sendJson(res, 400, { ok: false, error: "cwd must be an absolute path" });
  }

  const input: CreateSwimlaneRequest = {
    name,
    cwd,
    ...(sourceSwimlaneId ? { sourceSwimlaneId } : {}),
    ...(message ? { message } : {}),
  };

  try {
    const result = await runtime.createSwimlaneProgrammatic(input);
    return sendJson(res, 200, {
      ok: true,
      id: result.id,
      name: result.name,
      ...(result.warning ? { warning: result.warning } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return sendJson(res, 400, { ok: false, error: message });
  }
}
