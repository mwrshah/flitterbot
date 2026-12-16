import type http from "node:http";
import type { Skill } from "@earendil-works/pi-coding-agent";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { sendJson } from "./_shared.ts";

export function handleBrowserSkillsRoute(
  runtime: ControlSurfaceRuntime,
  _req: http.IncomingMessage,
  res: http.ServerResponse,
) {
  const defaultPi = runtime.swimlaneManager.getDefault();
  const session = defaultPi?.runtime?.session;
  if (!session) {
    return sendJson(res, 503, { ok: false, error: "Pi session not ready" });
  }
  const { skills } = session.resourceLoader.getSkills();
  const items = skills.map((s: Skill) => ({
    name: s.name,
    description: s.description,
    disableModelInvocation: s.disableModelInvocation,
  }));
  return sendJson(res, 200, { items });
}
