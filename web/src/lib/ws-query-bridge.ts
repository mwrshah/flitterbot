import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  applyTurnQueueSnapshot,
  createSurfaceLiveUpdater,
  latestHistoryPosition,
  refreshHistorySnapshot,
  surfaceQueryKey,
  upsertNewestHistoryItems,
} from "@/lib/conversation-history";
import { conversationState } from "@/lib/conversation-state";
import { streamingUiDebug } from "@/lib/debug-log";
import { surfaceTimelineInfiniteQueryOptions } from "@/lib/queries";
import type { ChatTimelineMessage, StatusResponse } from "@/lib/types";
import type { FlitterbotWsClient } from "@/lib/ws";
import type { ConversationEventPosition } from "../../../src/contracts/websocket.ts";

export function setupWsQueryBridge(deps: {
  queryClient: QueryClient;
  wsClient: FlitterbotWsClient;
}): () => void {
  const { queryClient, wsClient } = deps;
  const recovering = new Set<string>();
  const surfaceLiveUpdater = createSurfaceLiveUpdater(queryClient, () =>
    queryClient.ensureInfiniteQueryData(surfaceTimelineInfiniteQueryOptions()),
  );

  const reloadHistory = async (
    swimlaneId: string,
    resumePosition?: ConversationEventPosition,
    reason?: "prune",
  ) => {
    if (recovering.has(swimlaneId)) return;
    recovering.add(swimlaneId);
    wsClient.pauseSessionSubscription(swimlaneId);
    conversationState.clear(swimlaneId);

    try {
      await refreshHistorySnapshot(queryClient, swimlaneId, reason);
      if (wsClient.activeSubscriptionSwimlaneId() !== swimlaneId) return;
      wsClient.setResumePosition(
        swimlaneId,
        resumePosition ?? latestHistoryPosition(queryClient, swimlaneId),
      );
      wsClient.resumeSessionSubscription();
    } catch (error) {
      if (wsClient.activeSubscriptionSwimlaneId() === swimlaneId) {
        wsClient.resumeSessionSubscription();
      }
      toast.error(`Failed to reload session history: ${String(error)}`);
    } finally {
      recovering.delete(swimlaneId);
    }
  };

  const unsubscribeMessages = wsClient.subscribe((message) => {
    if (message.type === "subscribed") {
      if (message.swimlaneId === "*") {
        void queryClient.resetQueries({ queryKey: surfaceQueryKey, exact: true });
      }
      return;
    }

    const swimlaneId =
      "swimlaneId" in message && message.swimlaneId ? message.swimlaneId : undefined;

    if (message.type === "swimlanes_changed" || message.type === "status_changed") {
      queryClient.invalidateQueries({ queryKey: ["status"] });
      return;
    }

    if (message.type === "compaction_start" || message.type === "compaction_end") {
      const isCompacting = message.type === "compaction_start";
      void queryClient.invalidateQueries({ queryKey: ["status"] });
      queryClient.setQueryData<StatusResponse>(["status"], (status) => {
        if (!status) return status;
        if (!message.swimlaneId) return status;
        return {
          ...status,
          swimlanes: status.swimlanes.map((swimlane) =>
            swimlane.id === message.swimlaneId ? { ...swimlane, isCompacting } : swimlane,
          ),
        };
      });
    }

    if (message.type === "sessions_changed") {
      queryClient.invalidateQueries({
        queryKey: ["swimlanes-downstream-sessions", message.swimlaneId],
      });
      return;
    }

    if (message.type === "worktree_changed") {
      queryClient.invalidateQueries({ queryKey: ["swimlanes-worktree", message.swimlaneId] });
      return;
    }

    if (message.type === "error") {
      if (message.swimlaneId && wsClient.activeSubscriptionSwimlaneId() !== message.swimlaneId) {
        void refreshHistorySnapshot(queryClient, message.swimlaneId).catch(() => {});
        return;
      }
      if (message.swimlaneId) void reloadHistory(message.swimlaneId);
      toast.error(message.message);
      return;
    }

    if (message.type === "resources_reloaded") {
      queryClient.invalidateQueries({ queryKey: ["skills"] });
      toast.success("Resources reloaded");
      return;
    }

    if (!swimlaneId || recovering.has(swimlaneId)) return;

    if (message.type === "conversation_reset") {
      void queryClient.invalidateQueries({ queryKey: ["status"] });
      void reloadHistory(swimlaneId, message.position);
      return;
    }

    if (message.type === "history_rewritten") {
      void reloadHistory(swimlaneId, undefined, message.reason === "prune" ? "prune" : undefined);
      return;
    }

    if (message.type === "turn_queue_changed") {
      applyTurnQueueSnapshot(queryClient, swimlaneId, message);
      return;
    }

    if (message.type === "assistant_message_snapshot") {
      conversationState.messageSnapshot(swimlaneId, message.messageId, message.blocks);
      return;
    }

    if (message.type === "assistant_block_set") {
      conversationState.blockSet(swimlaneId, {
        messageId: message.messageId,
        contentIndex: message.contentIndex,
        block: message.block,
        tool: message.tool,
        active: message.active,
      });
      return;
    }

    if (message.type === "assistant_block_delta") {
      conversationState.blockDelta(swimlaneId, {
        messageId: message.messageId,
        contentIndex: message.contentIndex,
        blockType: message.blockType,
        delta: message.delta,
      });
      return;
    }

    if (message.type === "message_end") {
      upsertNewestHistoryItems(queryClient, swimlaneId, message.items);
      conversationState.finishMessage(swimlaneId);
      return;
    }

    if (message.type === "swimlane_surfaced") {
      const surfacedMessage: ChatTimelineMessage = {
        ...message.message,
        swimlaneId: message.message.swimlaneId ?? message.swimlaneId,
        swimlaneName: message.message.swimlaneName ?? message.swimlaneName,
      };
      if (!surfacedMessage.content.trim() && !surfacedMessage.images?.length) return;
      void surfaceLiveUpdater.update(surfacedMessage);
      return;
    }

    if (message.type === "tool_execution_update") {
      conversationState.tool(swimlaneId, {
        toolUseId: message.toolUseId,
        pending: true,
        partialResult: message.partialResult,
      });
      return;
    }

    if (message.type === "tool_execution_start") {
      conversationState.tool(swimlaneId, { toolUseId: message.toolUseId, pending: true });
      return;
    }

    if (message.type === "tool_execution_end") {
      conversationState.tool(swimlaneId, {
        toolUseId: message.toolUseId,
        pending: false,
        partialResult: message.result,
        isError: message.isError,
      });
      return;
    }

    if (message.type === "tool_result") {
      upsertNewestHistoryItems(queryClient, swimlaneId, [message.item]);
      conversationState.dropTool(swimlaneId, message.item.toolUseId);
      return;
    }

    if (message.type === "turn_end") {
      streamingUiDebug(
        "[debug][ws-bridge] turn_end: clearing transient state for session=%s",
        swimlaneId,
      );
      conversationState.clear(swimlaneId);
      return;
    }

    if (message.type === "agent_end") {
      conversationState.clear(swimlaneId);
      if (message.aborted) void reloadHistory(swimlaneId);
    }
  });

  let hasConnected = wsClient.connectionState === "connected";
  const unsubscribeConnection = wsClient.subscribeConnection((state) => {
    if (state !== "connected") return;
    if (hasConnected) void queryClient.invalidateQueries({ queryKey: ["status"] });
    hasConnected = true;
  });

  return () => {
    surfaceLiveUpdater.dispose();
    unsubscribeMessages();
    unsubscribeConnection();
  };
}
