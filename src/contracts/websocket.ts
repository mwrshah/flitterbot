import type {
  ChatTimelineItem,
  ChatTimelineMessage,
  ChatTimelineMessageBlock,
  ChatTimelineTool,
  ImageAttachment,
  MessageSource,
} from "./timeline.ts";

export const CONTROL_SURFACE_WS_PATH = "/ws";

export interface WebSocketClientMessageEvent {
  type: "message";
  text: string;
  images?: ImageAttachment[];
  targetSwimlaneId?: string;
  modelId?: string;
  clientMessageId?: string;
}

export interface ConversationEventPosition {
  incarnation: string;
  sequence: number;
}

export interface WebSocketClientSubscribeEvent {
  type: "subscribe";
  swimlaneId: string;
  eventTypes?: string[];
  after?: ConversationEventPosition;
}

export interface WebSocketClientUnsubscribeEvent {
  type: "unsubscribe";
  swimlaneId: string;
}

export interface WebSocketClientPingEvent {
  type: "ping";
}

export type ControlSurfaceWebSocketClientEvent =
  | WebSocketClientMessageEvent
  | WebSocketClientSubscribeEvent
  | WebSocketClientUnsubscribeEvent
  | WebSocketClientPingEvent;

export interface ConnectedWebSocketEvent {
  type: "connected";
  clientId: string;
}

export type QueuedTurnSummary = {
  id: string;
  source: MessageSource;
  text: string;
  metadata?: Record<string, unknown>;
  receivedAt: string;
  webClientId?: string;
};

export type TurnQueueItemSummary = Pick<
  QueuedTurnSummary,
  "id" | "source" | "text" | "receivedAt" | "webClientId"
> & {
  state: "open" | "accepting";
};

export type TurnQueueSnapshot = {
  version: number;
  items: TurnQueueItemSummary[];
};

export interface TurnQueueChangedWebSocketEvent extends TurnQueueSnapshot {
  type: "turn_queue_changed";
  swimlaneId: string;
}

export interface QueueItemStartWebSocketEvent {
  type: "queue_item_start";
  item: QueuedTurnSummary;
  swimlaneId: string;
}

export interface QueueItemEndWebSocketEvent {
  type: "queue_item_end";
  itemId: string;
  error?: string;
  swimlaneId: string;
}

export type AssistantBlockSnapshot = {
  block: ChatTimelineMessageBlock;
  tool?: ChatTimelineTool;
  active: boolean;
};

export interface AssistantBlockSetWebSocketEvent extends AssistantBlockSnapshot {
  type: "assistant_block_set";
  swimlaneId: string;
  messageId: string;
  contentIndex: number;
}

export interface AssistantMessageSnapshotWebSocketEvent {
  type: "assistant_message_snapshot";
  swimlaneId: string;
  messageId: string;
  blocks: AssistantBlockSnapshot[];
}

export interface AssistantBlockDeltaWebSocketEvent {
  type: "assistant_block_delta";
  swimlaneId: string;
  messageId: string;
  contentIndex: number;
  blockType: "text" | "thinking";
  delta: string;
}

export interface MessageEndWebSocketEvent {
  type: "message_end";
  swimlaneId: string;
  items: ChatTimelineItem[];
}

export interface ToolExecutionStartWebSocketEvent {
  type: "tool_execution_start";
  swimlaneId: string;
  tool: string;
  toolUseId: string;
  args: unknown;
  displayArgs?: unknown;
  timestamp: string;
}

export interface ToolExecutionEndWebSocketEvent {
  type: "tool_execution_end";
  swimlaneId: string;
  tool: string;
  toolUseId: string;
  result: unknown;
  isError: boolean;
  timestamp: string;
}

export interface ToolExecutionUpdateWebSocketEvent {
  type: "tool_execution_update";
  swimlaneId: string;
  toolUseId: string;
  partialResult: unknown;
  timestamp: string;
}

export interface ToolResultWebSocketEvent {
  type: "tool_result";
  swimlaneId: string;
  item: ChatTimelineTool;
}

export interface TurnEndWebSocketEvent {
  type: "turn_end";
  swimlaneId: string;
  timestamp: string;
}

export interface SwimlaneSurfacedWebSocketEvent {
  type: "swimlane_surfaced";
  message: ChatTimelineMessage;
  swimlaneId: string;
  swimlaneName?: string;
}

export interface SwimlanesChangedWebSocketEvent {
  type: "swimlanes_changed";
  reason: "created" | "closed" | "reopened" | "pinned" | "renamed" | "cwd_changed" | "reordered";
  swimlaneId: string;
  swimlaneName?: string;
}

export interface StatusChangedWebSocketEvent {
  type: "status_changed";
  subsystem: string;
  timestamp: string;
}

export interface PongWebSocketEvent {
  type: "pong";
}

export interface SubscribedWebSocketEvent {
  type: "subscribed";
  swimlaneId: string;
}

export interface ErrorWebSocketEvent {
  type: "error";
  message: string;
  swimlaneId?: string;
}

export interface SessionsChangedWebSocketEvent {
  type: "sessions_changed";
  swimlaneId: string;
  reason: "registered" | "ended" | "stopped";
}

export interface WorktreeChangedWebSocketEvent {
  type: "worktree_changed";
  swimlaneId: string;
}

export interface ResourcesReloadedWebSocketEvent {
  type: "resources_reloaded";
}

export interface AgentEndWebSocketEvent {
  type: "agent_end";
  swimlaneId: string;
  aborted?: boolean;
}

export interface CompactionStartWebSocketEvent {
  type: "compaction_start";
  swimlaneId: string;
  reason: "manual" | "threshold" | "overflow";
}

export interface CompactionEndWebSocketEvent {
  type: "compaction_end";
  swimlaneId: string;
  reason: "manual" | "threshold" | "overflow";
  aborted: boolean;
  willRetry: boolean;
  errorMessage?: string;
}

export interface HistoryRewrittenWebSocketEvent {
  type: "history_rewritten";
  swimlaneId: string;
  reason: "prune" | "compact";
}

export interface ConversationResetWebSocketEvent {
  type: "conversation_reset";
  swimlaneId: string;
  position: ConversationEventPosition;
  reason: "incarnation_changed" | "replay_expired";
}

type ControlSurfaceWebSocketServerEventPayload =
  | ConnectedWebSocketEvent
  | QueueItemStartWebSocketEvent
  | QueueItemEndWebSocketEvent
  | TurnQueueChangedWebSocketEvent
  | AssistantBlockSetWebSocketEvent
  | AssistantBlockDeltaWebSocketEvent
  | AssistantMessageSnapshotWebSocketEvent
  | MessageEndWebSocketEvent
  | ToolExecutionStartWebSocketEvent
  | ToolExecutionUpdateWebSocketEvent
  | ToolExecutionEndWebSocketEvent
  | ToolResultWebSocketEvent
  | TurnEndWebSocketEvent
  | AgentEndWebSocketEvent
  | CompactionStartWebSocketEvent
  | CompactionEndWebSocketEvent
  | HistoryRewrittenWebSocketEvent
  | ConversationResetWebSocketEvent
  | SwimlaneSurfacedWebSocketEvent
  | SwimlanesChangedWebSocketEvent
  | StatusChangedWebSocketEvent
  | SessionsChangedWebSocketEvent
  | WorktreeChangedWebSocketEvent
  | ResourcesReloadedWebSocketEvent
  | PongWebSocketEvent
  | SubscribedWebSocketEvent
  | ErrorWebSocketEvent;

export type ControlSurfaceWebSocketServerEvent = ControlSurfaceWebSocketServerEventPayload & {
  position?: ConversationEventPosition;
};
