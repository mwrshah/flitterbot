// Suppress the node:sqlite ExperimentalWarning before any imports that use it.
const _origWarningListeners = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (warning) => {
  if (warning.name === "ExperimentalWarning" && warning.message.includes("SQLite")) return;
  for (const listener of _origWarningListeners) (listener as (w: Error) => void)(warning);
});

import http from "node:http";
import { loadConfig } from "./config/load-config.ts";
import {
  CONTROL_SURFACE_ENDPOINTS,
  type HookRouteEventName,
  ROUTE_EVENT_TO_HOOK_EVENT,
} from "./contracts/index.ts";
import { InvalidJsonBodyError, sendJson } from "./routes/_shared.ts";
import { handleBrowserDirectoryCompletionsRoute } from "./routes/browser-directory-completions.ts";
import { handleBrowserDueTasksRoute } from "./routes/browser-due-tasks.ts";
import { handleBrowserModelsPinRoute, handleBrowserModelsRoute } from "./routes/browser-models.ts";
import { handleBrowserSessionSearchRoute } from "./routes/browser-session-search.ts";
import {
  handleBrowserSessionDetailRoute,
  handleBrowserSessionsRoute,
} from "./routes/browser-sessions.ts";
import { handleBrowserSkillsRoute } from "./routes/browser-skills.ts";
import { handleBrowserSwimlaneRoute } from "./routes/browser-swimlane.ts";
import { handleBrowserSwimlaneDiffRoute } from "./routes/browser-swimlane-diff.ts";
import { handleBrowserSwimlaneHistoryRoute } from "./routes/browser-swimlane-history.ts";
import { handleBrowserSwimlaneSessionsRoute } from "./routes/browser-swimlane-sessions.ts";
import { handleBrowserTranscriptRoute } from "./routes/browser-transcript.ts";
import {
  handleBrowserUserConfigGetRoute,
  handleBrowserUserConfigPutRoute,
} from "./routes/browser-user-config.ts";
import { handleCloseSwimlaneRoute } from "./routes/close-swimlane.ts";
import { handleCompactSwimlaneRoute } from "./routes/compact-swimlane.ts";
import { handleCreateSwimlaneRoute } from "./routes/create-swimlane.ts";
import { handleCronTickRoute } from "./routes/cron-tick.ts";
import { handleDirectSessionMessageRoute } from "./routes/direct-session-message.ts";
import { handleForkSwimlaneRoute } from "./routes/fork-swimlane.ts";
import { handleHookRoute } from "./routes/hooks.ts";
import { handleMessageRoute } from "./routes/message.ts";
import { handleMoveSwimlaneRoute } from "./routes/move-swimlane.ts";
import { handlePinSwimlaneRoute } from "./routes/pin-swimlane.ts";
import {
  handleAuthFlowCancelRoute,
  handleAuthFlowResponseRoute,
  handleAuthFlowRoute,
  handleAuthLoginRoute,
  handleAuthLogoutRoute,
  handleAuthProvidersRoute,
} from "./routes/provider-auth.ts";
import { handlePruneSwimlaneHistoryRoute } from "./routes/prune-swimlane-history.ts";
import { handleRenameSwimlaneRoute } from "./routes/rename-swimlane.ts";
import { handleReopenSwimlaneRoute } from "./routes/reopen-swimlane.ts";
import { handleRuntimeWhatsAppRoute } from "./routes/runtime-whatsapp.ts";
import { handleSetSwimlaneCwdRoute } from "./routes/set-swimlane-cwd.ts";
import { handleStatusRoute } from "./routes/status.ts";
import { handleStopRoute } from "./routes/stop.ts";
import { handleSwimlaneInterruptRoute } from "./routes/swimlane-interrupt.ts";
import { handleSwimlaneModelRoute } from "./routes/swimlane-model.ts";
import { handleRemoveTurnQueueItemRoute } from "./routes/turn-queue.ts";
import { ControlSurfaceRuntime } from "./runtime.ts";
import { errorDetail, errorMessage, formatStartupFailure } from "./startup-error.ts";

let runtime: ControlSurfaceRuntime | undefined;

process.on("SIGTERM", () => {
  void runtime?.stop("sigterm").finally(() => process.exit(0));
  if (!runtime) process.exit(0);
});
process.on("SIGINT", () => {
  void runtime?.stop("sigint").finally(() => process.exit(0));
  if (!runtime) process.exit(0);
});
process.on("uncaughtException", (error) => {
  console.error(errorDetail(error));
  void runtime?.stop("uncaught_exception", true).finally(() => process.exit(1));
  if (!runtime) process.exit(1);
});
process.on("unhandledRejection", (error) => {
  console.error(errorDetail(error));
  void runtime?.stop("unhandled_rejection", true).finally(() => process.exit(1));
  if (!runtime) process.exit(1);
});

try {
  runtime = new ControlSurfaceRuntime(await loadConfig());
  const activeRuntime = runtime;
  const server = createServer(activeRuntime);
  activeRuntime.attachServer(server);

  await activeRuntime.start();
  server.listen(
    activeRuntime.config.controlSurfacePort,
    activeRuntime.config.controlSurfaceHost,
    () => {
      console.log(
        `Flitterbot control surface listening on http://${activeRuntime.config.controlSurfaceHost}:${activeRuntime.config.controlSurfacePort}`,
      );
    },
  );
} catch (error) {
  console.error(formatStartupFailure(error));
  await runtime?.stop("startup_failure", true).catch((stopError) => {
    console.error(`Failed to stop runtime after startup failure: ${errorDetail(stopError)}`);
  });
  process.exit(1);
}

function createServer(runtime: ControlSurfaceRuntime): http.Server {
  const server = http.createServer(async (req, res) => {
    applyCorsHeaders(res);
    if ((req.method ?? "GET") === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }
    try {
      await runtime.refreshConfig();
      await routeRequest(runtime, req, res);
    } catch (error) {
      if (error instanceof InvalidJsonBodyError) {
        sendJson(res, 400, { ok: false, error: error.message });
        return;
      }
      runtime.log(`unhandled route error: ${errorDetail(error)}`);
      sendJson(res, 500, { ok: false, error: errorMessage(error) });
    }
  });

  server.on("upgrade", (req, socket: import("node:net").Socket, head) => {
    void runtime
      .refreshConfig()
      .then(() => {
        if (!runtime.handleUpgrade(req, socket, head)) socket.destroy();
      })
      .catch((error) => {
        runtime.log(errorMessage(error));
        socket.destroy();
      });
  });

  return server;
}

function applyCorsHeaders(res: http.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
}

async function routeRequest(
  runtime: ControlSurfaceRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const method = req.method ?? "GET";
  const url = new URL(
    req.url ?? "/",
    `http://${runtime.config.controlSurfaceHost}:${runtime.config.controlSurfacePort}`,
  );
  const pathname = url.pathname;
  const segments = pathname.split("/").filter(Boolean);

  if (method === "GET" && pathname === "/api/auth/providers") {
    return handleAuthProvidersRoute(runtime, req, res);
  }
  if (method === "POST" && pathname === "/api/auth/login") {
    return handleAuthLoginRoute(runtime, req, res);
  }
  if (segments[0] === "api" && segments[1] === "auth" && segments[2] === "flows" && segments[3]) {
    const flowId = decodeURIComponent(segments[3]);
    if (method === "GET" && !segments[4]) {
      return handleAuthFlowRoute(runtime, req, res, flowId);
    }
    if (method === "POST" && segments[4] === "respond" && !segments[5]) {
      return handleAuthFlowResponseRoute(runtime, req, res, flowId);
    }
    if (method === "DELETE" && !segments[4]) {
      return handleAuthFlowCancelRoute(runtime, req, res, flowId);
    }
  }
  if (
    method === "DELETE" &&
    segments[0] === "api" &&
    segments[1] === "auth" &&
    segments[2] === "providers" &&
    segments[3] &&
    !segments[4]
  ) {
    return handleAuthLogoutRoute(runtime, req, res, decodeURIComponent(segments[3]));
  }

  if (
    method === CONTROL_SURFACE_ENDPOINTS.status.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.status.path
  ) {
    return handleStatusRoute(runtime, req, res);
  }
  if (
    method === CONTROL_SURFACE_ENDPOINTS.message.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.message.path
  ) {
    return handleMessageRoute(runtime, req, res);
  }
  if (method === "POST" && segments[0] === "hook" && segments[1]) {
    const eventName = segments[1] as HookRouteEventName;
    if (eventName in ROUTE_EVENT_TO_HOOK_EVENT) {
      return handleHookRoute(runtime, req, res, eventName);
    }
    runtime.log(`hook ${segments[1]}: unknown event, rejecting`);
    return sendJson(res, 404, { ok: false, error: `Unknown hook route event: ${segments[1]}` });
  }
  if (
    method === CONTROL_SURFACE_ENDPOINTS.stop.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.stop.path
  ) {
    return handleStopRoute(runtime, req, res);
  }
  if (
    method === CONTROL_SURFACE_ENDPOINTS.cronTick.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.cronTick.path
  ) {
    return handleCronTickRoute(runtime, req, res);
  }
  if (
    method === CONTROL_SURFACE_ENDPOINTS.sessions.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.sessions.path
  ) {
    return handleBrowserSessionsRoute(runtime, req, res);
  }
  if (
    method === CONTROL_SURFACE_ENDPOINTS.swimlanesHistory.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.swimlanesHistory.path
  ) {
    return handleBrowserSwimlaneHistoryRoute(runtime, req, res);
  }
  if (
    method === CONTROL_SURFACE_ENDPOINTS.skills.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.skills.path
  ) {
    return handleBrowserSkillsRoute(runtime, req, res);
  }
  if (
    method === CONTROL_SURFACE_ENDPOINTS.models.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.models.path
  ) {
    return handleBrowserModelsRoute(runtime, req, res);
  }
  if (method === "POST" && pathname === "/api/models/pin") {
    return handleBrowserModelsPinRoute(runtime, req, res);
  }
  if (
    method === CONTROL_SURFACE_ENDPOINTS.directoryCompletions.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.directoryCompletions.path
  ) {
    return handleBrowserDirectoryCompletionsRoute(runtime, req, res);
  }
  if (
    method === CONTROL_SURFACE_ENDPOINTS.sessionSearch.method &&
    pathname === CONTROL_SURFACE_ENDPOINTS.sessionSearch.path
  ) {
    return handleBrowserSessionSearchRoute(runtime, req, res);
  }
  if (method === "GET" && pathname === "/api/tasks/due") {
    return handleBrowserDueTasksRoute(req, res);
  }
  if (
    method === "GET" &&
    segments[0] === "api" &&
    segments[1] === "sessions" &&
    segments[2] &&
    segments[3] === "transcript"
  ) {
    return handleBrowserTranscriptRoute(runtime, req, res, decodeURIComponent(segments[2]));
  }
  if (method === "GET" && segments[0] === "api" && segments[1] === "sessions" && segments[2]) {
    return handleBrowserSessionDetailRoute(runtime, req, res, decodeURIComponent(segments[2]));
  }
  if (method === "POST" && segments[0] === "sessions" && segments[1] && segments[2] === "message") {
    return handleDirectSessionMessageRoute(runtime, req, res, decodeURIComponent(segments[1]));
  }

  if (method === "POST" && segments[0] === "api" && segments[1] === "streams" && !segments[2]) {
    return handleCreateSwimlaneRoute(runtime, req, res);
  }
  if (
    segments[0] === "api" &&
    segments[1] === "streams" &&
    segments[2] &&
    segments[3] &&
    !segments[4]
  ) {
    const swimlaneId = decodeURIComponent(segments[2]);
    const action = segments[3];
    if (method === "GET" && action === "history") {
      return handleBrowserSwimlaneHistoryRoute(runtime, req, res, swimlaneId);
    }
    if (method === "GET" && action === "sessions") {
      return handleBrowserSwimlaneSessionsRoute(runtime, req, res, swimlaneId);
    }
    if (method === "GET" && action === "worktree") {
      return handleBrowserSwimlaneRoute(runtime, req, res, swimlaneId);
    }
    if (method === "GET" && action === "diff") {
      return handleBrowserSwimlaneDiffRoute(runtime, req, res, swimlaneId);
    }
    if (method === "PUT" && action === "name") {
      return handleRenameSwimlaneRoute(runtime, req, res, swimlaneId);
    }
    if (method === "PUT" && action === "pin") {
      return handlePinSwimlaneRoute(runtime, req, res, swimlaneId);
    }
    if (method === "PUT" && action === "model") {
      return handleSwimlaneModelRoute(runtime, req, res, swimlaneId);
    }
    if (method === "POST" && action === "move") {
      return handleMoveSwimlaneRoute(runtime, req, res, swimlaneId);
    }
    if (method === "POST" && action === "close") {
      return handleCloseSwimlaneRoute(runtime, req, res, swimlaneId);
    }
    if (method === "POST" && action === "reopen") {
      return handleReopenSwimlaneRoute(runtime, req, res, swimlaneId);
    }
    if (method === "POST" && action === "cwd") {
      return handleSetSwimlaneCwdRoute(runtime, req, res, swimlaneId);
    }
    if (method === "POST" && action === "fork") {
      return handleForkSwimlaneRoute(runtime, req, res, swimlaneId);
    }
    if (method === "POST" && action === "compact") {
      return handleCompactSwimlaneRoute(runtime, req, res, swimlaneId);
    }
    if (method === "POST" && action === "prune") {
      return handlePruneSwimlaneHistoryRoute(runtime, req, res, swimlaneId);
    }
    if (method === "POST" && action === "interrupt") {
      return handleSwimlaneInterruptRoute(runtime, req, res, swimlaneId);
    }
  }
  if (
    method === "DELETE" &&
    segments[0] === "api" &&
    segments[1] === "streams" &&
    segments[2] &&
    segments[3] === "turn-queue" &&
    segments[4] &&
    !segments[5]
  ) {
    return handleRemoveTurnQueueItemRoute(
      runtime,
      req,
      res,
      decodeURIComponent(segments[2]),
      decodeURIComponent(segments[4]),
    );
  }
  if (
    (method === CONTROL_SURFACE_ENDPOINTS.runtimeWhatsAppStart.method &&
      pathname === CONTROL_SURFACE_ENDPOINTS.runtimeWhatsAppStart.path) ||
    (method === CONTROL_SURFACE_ENDPOINTS.runtimeWhatsAppStop.method &&
      pathname === CONTROL_SURFACE_ENDPOINTS.runtimeWhatsAppStop.path)
  ) {
    return handleRuntimeWhatsAppRoute(
      runtime,
      req,
      res,
      pathname.endsWith("/start") ? "start" : "stop",
    );
  }

  if (segments[0] === "api" && segments[1] === "user-config" && segments[2] && !segments[3]) {
    const userId = decodeURIComponent(segments[2]);
    if (method === "GET") {
      return handleBrowserUserConfigGetRoute(runtime, req, res, userId);
    }
    if (method === "PUT") {
      return handleBrowserUserConfigPutRoute(runtime, req, res, userId);
    }
  }

  return sendJson(res, 404, { ok: false, error: `No route for ${method} ${pathname}` });
}
