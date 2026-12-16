import type http from "node:http";
import { getInputSurfaceHistory } from "../blackboard/query-messages.ts";
import {
  getSwimlaneById,
  listOpenSwimlanes,
  listRecentlyClosedSwimlanes,
} from "../blackboard/swimlanes.ts";
import type {
  ChatTimelineItem,
  ChatTimelineMessage,
  SwimlanesHistoryLimit,
  SwimlanesHistoryResponse,
} from "../contracts/index.ts";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import {
  buildUserMessageIndex,
  decodeHistoryCursor,
  type HistoryCursor,
  parseVisibleRowLimit,
  readSwimlanesHistory,
  readSwimlanesHistoryFromSession,
  takePageEndingBeforeCursor,
} from "../swimlanes/history.ts";
import type { ManagedSwimlane } from "../swimlanes/swimlane-manager.ts";
import { enrichTimelineToolDisplays } from "../swimlanes/tool-display.ts";
import { sendJson } from "./_shared.ts";

function readSessionHistory(
  managed: ManagedSwimlane,
  historyMode: "input" | "agent",
): ChatTimelineItem[] {
  const snapshot = managed.state.getSnapshot();
  if (!snapshot.id) return [];

  let items: ChatTimelineItem[];

  const session = managed.runtime?.session;
  if (session && session.sessionId === snapshot.id) {
    const liveItems = readSwimlanesHistoryFromSession(session.sessionManager, historyMode);
    if (liveItems.length > 0 || !snapshot.sessionFile) {
      items = liveItems;
    } else if (snapshot.sessionFile) {
      items = readSwimlanesHistory(snapshot.id, snapshot.sessionFile, historyMode);
    } else {
      return [];
    }
  } else if (snapshot.sessionFile) {
    items = readSwimlanesHistory(snapshot.id, snapshot.sessionFile, historyMode);
  } else {
    return [];
  }

  if (historyMode === "input" && snapshot.busy && items.length > 0) {
    const last = items[items.length - 1]!;
    if (last.kind === "message" && last.role === "assistant") {
      items = items.slice(0, -1);
    }
  }

  return items;
}

function takeSessionHistoryPage(
  items: ChatTimelineItem[],
  visibleRowLimit: SwimlanesHistoryLimit,
  cursor: HistoryCursor | null,
): SwimlanesHistoryResponse | null {
  const page = takePageEndingBeforeCursor(items, visibleRowLimit, cursor);
  if (!page) return null;
  return {
    ...page,
    ...(!cursor && visibleRowLimit !== "all"
      ? { userMessageIndex: buildUserMessageIndex(items) }
      : {}),
  };
}

export async function handleBrowserSwimlaneHistoryRoute(
  runtime: ControlSurfaceRuntime,
  request: http.IncomingMessage,
  response: http.ServerResponse,
  swimlaneId: string | null = null,
) {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  const historyMode = url.searchParams.get("surface") === "input" ? "input" : "agent";
  const visibleRowLimit = parseVisibleRowLimit(url.searchParams.get("limit"));
  const beforeParam = url.searchParams.get("before");

  let cursor: HistoryCursor | null = null;
  if (beforeParam !== null && beforeParam !== "") {
    cursor = decodeHistoryCursor(beforeParam);
    if (!cursor) return sendJson(response, 400, { error: "Invalid cursor" });
  }

  try {
    return await handleBrowserSwimlaneHistoryRouteInner(
      runtime,
      response,
      historyMode,
      swimlaneId,
      visibleRowLimit,
      cursor,
    );
  } catch (err) {
    const ctx = swimlaneId ? `swimlaneId=${swimlaneId}` : "aggregated";
    console.error("swimlanes-history route error (%s, mode=%s): %O", ctx, historyMode, err);
    const body: SwimlanesHistoryResponse = { items: [] };
    return sendJson(response, 500, body);
  }
}

async function handleBrowserSwimlaneHistoryRouteInner(
  runtime: ControlSurfaceRuntime,
  response: http.ServerResponse,
  historyMode: "input" | "agent",
  swimlaneId: string | null,
  visibleRowLimit: SwimlanesHistoryLimit,
  cursor: HistoryCursor | null,
) {
  if (historyMode === "input" && !swimlaneId) {
    const swimlaneIds = [
      ...listOpenSwimlanes(runtime.blackboard),
      ...listRecentlyClosedSwimlanes(runtime.blackboard),
    ].map((row) => row.id);
    const rows = getInputSurfaceHistory(runtime.blackboard, swimlaneIds);
    const items: ChatTimelineItem[] = rows.map(
      (row): ChatTimelineMessage => ({
        id: row.id,
        kind: "message",
        role: row.direction === "inbound" ? "user" : "assistant",
        content: row.content,
        source: row.source,
        swimlaneId: row.swimlane_id ?? undefined,
        swimlaneName: row.swimlane_name ?? undefined,
        createdAt: row.created_at,
      }),
    );

    const page = takePageEndingBeforeCursor(items, visibleRowLimit, cursor);
    if (!page) return sendJson(response, 400, { error: "Invalid cursor" });
    const body: SwimlanesHistoryResponse = page;
    return sendJson(response, 200, body);
  }

  const targetSession = swimlaneId
    ? runtime.swimlaneManager.get(swimlaneId)
    : runtime.swimlaneManager.getDefault();

  if (!targetSession) {
    if (swimlaneId) {
      const row = getSwimlaneById(runtime.blackboard, swimlaneId);
      if (row?.session_file) {
        const historyPosition = !cursor ? runtime.wsHub.historyPosition(swimlaneId) : undefined;
        const diskItems = readSwimlanesHistory(swimlaneId, row.session_file, historyMode);
        if (diskItems.length > 0) {
          const formatter =
            runtime.swimlaneManager.toolDisplayCache.formatterForSwimlane(swimlaneId);
          const enriched = enrichTimelineToolDisplays(diskItems, formatter);
          const page = takeSessionHistoryPage(enriched, visibleRowLimit, cursor);
          if (!page) return sendJson(response, 400, { error: "Invalid cursor" });
          const body: SwimlanesHistoryResponse = {
            ...(historyPosition ? { historyPosition } : {}),
            ...page,
          };
          return sendJson(response, 200, body);
        }
        console.warn(
          "swimlanes-history: swimlane in DB but no history on disk (swimlaneId=%s, file=%s)",
          swimlaneId,
          row.session_file,
        );
      }
    }
    console.warn(
      "swimlanes-history: swimlane not found (swimlaneId=%s, mode=%s)",
      swimlaneId ?? "none",
      historyMode,
    );
    return sendJson(response, 404, { error: "Swimlane not found" });
  }

  const snapshot = targetSession.state.getSnapshot();
  const historyPosition =
    !cursor && snapshot.id ? runtime.wsHub.historyPosition(snapshot.id) : undefined;
  let items = readSessionHistory(targetSession, historyMode);
  if (targetSession.swimlaneName) {
    for (const item of items) {
      if (item.kind === "message") {
        item.swimlaneName = targetSession.swimlaneName;
      }
    }
  }
  if (snapshot.id) {
    const formatter = runtime.swimlaneManager.toolDisplayCache.formatterForSwimlane(snapshot.id);
    items = enrichTimelineToolDisplays(items, formatter);
  }
  const page = takeSessionHistoryPage(items, visibleRowLimit, cursor);
  if (!page) return sendJson(response, 400, { error: "Invalid cursor" });
  const body: SwimlanesHistoryResponse = {
    ...(historyPosition ? { historyPosition } : {}),
    ...(!cursor ? { turnQueue: targetSession.queue.getSnapshot() } : {}),
    ...page,
  };
  return sendJson(response, 200, body);
}
