import type http from "node:http";
import { getActiveManagedSessionsBySwimlane } from "../blackboard/query-sessions.ts";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { sendEscapeToTmuxSession } from "../tmux-sessions/tmux.ts";
import { requireBearer, sendJson } from "./_shared.ts";

export async function handleSwimlaneInterruptRoute(
  runtime: ControlSurfaceRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  swimlaneId: string,
): Promise<void> {
  if (!requireBearer(req, runtime.config.controlSurfaceToken)) {
    return sendJson(res, 401, { ok: false, error: "unauthorized" });
  }

  let interrupt: { bashAborted: boolean; settlement: Promise<void> } | null;
  try {
    interrupt = runtime.swimlaneManager.interruptSwimlane(swimlaneId);
  } catch (error) {
    const body = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
    return sendJson(res, 409, body);
  }
  if (!interrupt) {
    const body = { ok: false, error: "swimlane not found" };
    return sendJson(res, 404, body);
  }
  const { bashAborted } = interrupt;

  const ccSessions = getActiveManagedSessionsBySwimlane(runtime.blackboard, swimlaneId);
  let signaledSessions = 0;
  const downstreamSignals = ccSessions.flatMap((ccSession) =>
    ccSession.tmuxSession
      ? [
          sendEscapeToTmuxSession(ccSession.tmuxSession)
            .then(() => {
              signaledSessions++;
            })
            .catch(() => {}),
        ]
      : [],
  );
  void interrupt.settlement.catch((error) => {
    runtime.log(
      `swimlane interrupt settlement failed for ${swimlaneId}: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  await Promise.all(downstreamSignals);

  runtime.log(
    `swimlane interrupt: aborted turn for ${swimlaneId}${bashAborted ? " (bash killed)" : ""}, signaled ${signaledSessions} downstream session(s)`,
  );

  const body = { ok: true, id: swimlaneId, signaledSessions };
  return sendJson(res, 200, body);
}
