import type { AuthEvent, AuthPrompt, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Skill } from "@earendil-works/pi-coding-agent";
import type { ShortcutActionId } from "../shortcuts/catalog.ts";
import type { ShortcutBinding } from "../shortcuts/registry.ts";
import type { ClaudeSessionStatus, SwimlaneStatus, SwimlaneType } from "./blackboard.ts";
import type { ChatTimelineItem, MessageSource } from "./timeline.ts";
import type {
  SendMessageToTmuxSessionFailureReason,
  TmuxDeliveryMethod,
  TmuxSessionInspection,
} from "./tmux-bridge.ts";
import type { UserMessageIndexEntry } from "./user-message-index.ts";
import type { ConversationEventPosition, TurnQueueSnapshot } from "./websocket.ts";

export type BlackboardHealth = "ok" | "error";
export type WhatsAppDaemonStatus =
  | "unknown"
  | "disabled"
  | "stopped"
  | "starting"
  | "auth_required"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "logged_out"
  | "error"
  | "stopping";

export interface WhatsAppRuntimeStatus {
  status: WhatsAppDaemonStatus;
  pid?: number | null;
  managedByControlSurface: boolean;
  requiresManualAuth?: boolean;
}

export interface SwimlaneModelInfo {
  id: string;
  provider: string;
  modelId: string;
  thinkingLevel?: ModelThinkingLevel;
}

export interface SwimlaneSummary {
  id: string;
  name: string;
  type: SwimlaneType;
  status: SwimlaneStatus;
  sessionFile: string | null;
  messageCount: number;
  lastPromptAt: string | null;
  busy: boolean;
  isCompacting: boolean;
  model?: SwimlaneModelInfo;
  cwd: string;
  repoPath: string | null;
  worktreePath: string | null;
  baseBranch: string | null;
  pinned: boolean;
  userId: string | null;
  sortOrder: string | null;
  downstreamSessionCount: number;
  createdAt: string;
  closedAt: string | null;
  closeReason: string | null;
  pendingModelId?: string;
  pendingThinkingLevel?: ModelThinkingLevel;
}

export interface ClaudeSessionListItem {
  sessionId: string;
  tmuxSession: string | null;
  cwd: string;
  project: string;
  projectLabel: string | null;
  model: string | null;
  permissionMode: string | null;
  source: string | null;
  status: ClaudeSessionStatus;
  transcriptPath: string | null;
  taskDescription: string | null;
  todoistTaskId: string | null;
  agentManaged: boolean;
  sessionEndReason: string | null;
  swimlaneId: string | null;
  startedAt: string;
  endedAt: string | null;
  lastEventAt: string;
  lastToolStartedAt: string | null;
}

export type ShortcutBindingsConfig = Partial<Record<ShortcutActionId, ShortcutBinding[]>>;

export interface StatusResponse {
  ok: true;
  pid: number;
  uptime: number;
  defaultSwimlaneId: string | null;
  whatsapp: WhatsAppRuntimeStatus;
  blackboard: BlackboardHealth;
  swimlanes: SwimlaneSummary[];
  shortcuts: ShortcutBindingsConfig;
}

export interface MessageRequest {
  text: string;
  source?: MessageSource;
  metadata?: Record<string, unknown>;
  images?: Array<{ data: string; mimeType: string }>;
  targetSwimlaneId?: string;
}

export interface ModelListItem {
  id: string;
  label: string;
  provider: string;
  modelId: string;
  thinkingLevel?: ModelThinkingLevel;
  reasoning?: boolean;
  supportsXhigh?: boolean;
  supportsMax?: boolean;
  name?: string;
  contextWindow?: number;
  authKind: "subscription" | "api_key" | "none";
}

export interface ModelsListResponse {
  pinned: ModelListItem[];
  all: ModelListItem[];
  initialModelIds: string[];
  defaultModel: string;
  defaultThinkingLevel: ModelThinkingLevel;
}

export interface ModelsMutationResponse extends ModelsListResponse {
  ok: true;
}

export interface ModelChangeAcceptedResponse {
  ok: true;
  queued: true;
}

export interface MessageResponse {
  ok: boolean;
}

export interface SwimlaneLaunchArgs {
  name: string;
  cwd: string;
  message: string;
}

export interface CreateSwimlaneRequest {
  name?: string;
  cwd?: string;
  message?: string;
  sourceSwimlaneId?: string;
}

export interface ClaudeHookPayload {
  hook_event_name?: string;
  event_name?: string;
  session_id?: string;
  tool_name?: string;
  tool_use_id?: string;
  cwd?: string;
  model?: string;
  permission_mode?: string;
  source?: string;
  transcript_path?: string;
  reason?: string;
  timestamp?: string;
  [key: string]: unknown;
}

export interface HookResponse {
  ok: boolean;
  filtered?: boolean;
  bookkeeping?: boolean;
}

export interface SessionsListResponse {
  items: ClaudeSessionListItem[];
}

export interface DownstreamSessionItem {
  sessionId: string;
  status: ClaudeSessionStatus;
  swimlaneId: string | null;
  swimlaneName: string | null;
  tmuxSession: string | null;
  cwd: string | null;
  taskDescription: string | null;
  project: string | null;
}

export interface DownstreamSessionsListResponse {
  items: DownstreamSessionItem[];
}

export interface DueTaskItem {
  id: string;
  description: string;
  details: string | null;
}

export interface DueTaskProject {
  id: string;
  name: string;
  tasks: DueTaskItem[];
}

export interface DueTasksResponse {
  projects: DueTaskProject[];
}

export interface SessionDetailResponse {
  session: ClaudeSessionListItem;
  tmux?: TmuxSessionInspection | null;
}

export const SWIMLANES_HISTORY_DEFAULT_VISIBLE_ROW_LIMIT = 30;
export const SWIMLANES_HISTORY_MAX_VISIBLE_ROW_LIMIT = 200;
export type SwimlanesHistoryLimit = number | "all";

export interface SwimlanesHistoryResponse {
  items: ChatTimelineItem[];
  userMessageIndex?: UserMessageIndexEntry[];
  historyPosition?: ConversationEventPosition;
  turnQueue?: TurnQueueSnapshot;
  olderPageCursor?: string | null;
}

export type RemoveTurnQueueItemResponse = TurnQueueSnapshot & {
  removed: boolean;
  accepting: boolean;
};

export interface DirectSessionMessageRequest {
  text: string;
}

export type DirectSessionMessageFailureReason =
  | "ended"
  | "no_tmux_session"
  | "busy"
  | "stale_or_ambiguous"
  | SendMessageToTmuxSessionFailureReason;

export interface DirectSessionMessageResponse {
  ok: boolean;
  sessionId: string;
  delivery?: TmuxDeliveryMethod;
  busy?: boolean;
  reason?: DirectSessionMessageFailureReason;
  error?: string;
}

export type RuntimeWhatsAppControlResponse = Omit<WhatsAppRuntimeStatus, "pid"> & {
  ok: boolean;
  pid?: number;
};

export type SkillListItem = Pick<Skill, "name" | "description" | "disableModelInvocation">;

export interface SkillsListResponse {
  items: SkillListItem[];
}

export interface DirectoryCompletionItem {
  name: string;
  kind: "directory" | "file";
  path: string;
  insertText: string;
}

export interface DirectoryCompletionsResponse {
  items: DirectoryCompletionItem[];
  cwd: string;
  query: string;
}

export interface SessionSearchResponse {
  matches: Array<{ swimlaneId: string; matchCount: number }>;
}

export interface AuthProvider {
  id: string;
  name: string;
  oauthName: string;
  loginLabel?: string;
  searchText: string;
  connected: boolean;
}

export interface AuthProvidersResponse {
  providers: AuthProvider[];
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type AuthFlowPrompt = DistributiveOmit<AuthPrompt, "signal"> & { id: string };

export interface AuthFlowSnapshot {
  id: string;
  status: "running" | "succeeded" | "failed" | "cancelled";
  providerId: string;
  events: AuthEvent[];
  prompt?: AuthFlowPrompt;
  error?: string;
}

export interface StopResponse {
  ok: boolean;
  message: string;
}

export type SwimlaneInterruptResponse =
  | { ok: true; id: string; signaledSessions: number }
  | { ok: false; error: string };

export type CronTickAction = "enqueued" | "skipped";
export type CronTickReason =
  | "idle_check"
  | "stale_check"
  | "pi_active"
  | "pi_ended"
  | "whatsapp_disconnected"
  | "circuit_breaker"
  | "no_actionable_state";

export interface CronTickResponse {
  ok: true;
  action: CronTickAction;
  reason: CronTickReason;
  flags?: string[];
}

export const CONTROL_SURFACE_ENDPOINTS = {
  status: {
    method: "GET",
    path: "/status",
    auth: "none",
  },
  message: {
    method: "POST",
    path: "/message",
    auth: "bearer",
  },
  hook: {
    method: "POST",
    path: "/hook/:event",
    auth: "bearer",
  },
  sessions: {
    method: "GET",
    path: "/api/sessions",
    auth: "none",
  },
  sessionDetail: {
    method: "GET",
    path: "/api/sessions/:sessionId",
    auth: "none",
  },
  swimlanesHistory: {
    method: "GET",
    path: "/api/streams/history",
    auth: "none",
  },
  sessionTranscript: {
    method: "GET",
    path: "/api/sessions/:sessionId/transcript",
    auth: "none",
  },
  sessionMessage: {
    method: "POST",
    path: "/sessions/:sessionId/message",
    auth: "bearer",
  },
  runtimeWhatsAppStart: {
    method: "POST",
    path: "/runtime/whatsapp/start",
    auth: "bearer",
  },
  runtimeWhatsAppStop: {
    method: "POST",
    path: "/runtime/whatsapp/stop",
    auth: "bearer",
  },
  skills: {
    method: "GET",
    path: "/api/skills",
    auth: "none",
  },
  models: {
    method: "GET",
    path: "/api/models",
    auth: "none",
  },
  modelsPin: {
    method: "POST",
    path: "/api/models/pin",
    auth: "bearer",
  },
  stop: {
    method: "POST",
    path: "/stop",
    auth: "bearer",
  },
  cronTick: {
    method: "POST",
    path: "/cron/tick",
    auth: "bearer",
  },
  swimlaneSessions: {
    method: "GET",
    path: "/api/streams/:id/sessions",
    auth: "none",
  },
  swimlaneInterrupt: {
    method: "POST",
    path: "/api/streams/:id/interrupt",
    auth: "bearer",
  },
  swimlaneMove: {
    method: "POST",
    path: "/api/streams/:id/move",
    auth: "bearer",
  },
  swimlaneModel: {
    method: "PUT",
    path: "/api/streams/:id/model",
    auth: "bearer",
  },
  directoryCompletions: {
    method: "GET",
    path: "/api/directory-completions",
    auth: "none",
  },
  sessionSearch: {
    method: "GET",
    path: "/api/session-search",
    auth: "none",
  },
  swimlanePrune: {
    method: "POST",
    path: "/api/streams/:id/prune",
    auth: "bearer",
  },
  swimlaneFork: {
    method: "POST",
    path: "/api/streams/:id/fork",
    auth: "bearer",
  },
  swimlaneCompact: {
    method: "POST",
    path: "/api/streams/:id/compact",
    auth: "bearer",
  },
} as const;
