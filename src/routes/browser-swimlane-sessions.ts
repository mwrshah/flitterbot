import type http from "node:http";
import { getSessionsBySwimlaneId } from "../blackboard/query-sessions.ts";
import type { DownstreamSessionsListResponse } from "../contracts/index.ts";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { sendJson } from "./_shared.ts";

export async function handleBrowserSwimlaneSessionsRoute(
  runtime: ControlSurfaceRuntime,
  _request: http.IncomingMessage,
  response: http.ServerResponse,
  swimlaneId: string,
) {
  const body: DownstreamSessionsListResponse = {
    items: getSessionsBySwimlaneId(runtime.blackboard, swimlaneId),
  };
  return sendJson(response, 200, body);
}
