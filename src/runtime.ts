import crypto from "node:crypto";
import fs from "node:fs";
import type http from "node:http";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentSession, CompactionResult, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ProviderAuthManager } from "./auth/provider-auth.ts";
import { type BlackboardDatabase, openBlackboard, pingBlackboard } from "./blackboard/db.ts";
import { clearAllHealthFlags, setHealthFlag } from "./blackboard/query-health-flags.ts";
import {
  getRecentDefaultMessages,
  persistInboundMessage,
  persistOutboundMessage,
} from "./blackboard/query-messages.ts";
import {
  findIdleCleanupCandidates,
  getSessionById,
  insertSession,
  listSessions,
  markSessionEnded,
  markStaleSessions,
  updateSessionStop,
} from "./blackboard/query-sessions.ts";
import {
  deleteClosedSwimlanes,
  getLatestDefaultSwimlane,
  getLatestSwimlaneCreatedAt,
  getSwimlaneById,
  getSwimlaneByName,
  listOpenSwimlanes,
  listRecentlyClosedSwimlanes,
  setSwimlaneModel as persistSwimlaneModel,
  setSwimlaneName,
  touchSwimlaneDatetime,
  touchSwimlanePrompt,
} from "./blackboard/swimlanes.ts";
import { createQueryBlackboardTool } from "./blackboard/tool-query-blackboard.ts";
import { classifyContextRelevance } from "./classifier/context-relevance.ts";
import { updateConfiguration } from "./config/documents.ts";
import { loadConfig } from "./config/load-config.ts";
import { resolveModelEntry, resolveModelEntryId } from "./config/models.ts";
import type { FlitterbotConfig } from "./config/schema.ts";
import type {
  ClaudeHookPayload,
  ControlSurfaceWebSocketClientEvent,
  WhatsAppDaemonStatus as ControlSurfaceWhatsAppStatus,
  CreateSwimlaneRequest,
  DaemonCommand,
  DaemonResponse,
  DirectSessionMessageResponse,
  HookResponse,
  MessageMetadata,
  RuntimeWhatsAppControlResponse,
  ClaudeSessionListItem as SessionListItem,
  StatusResponse,
  SwimlaneModelInfo,
  SwimlaneRoutingMeta,
  SwimlaneSurfacedWebSocketEvent,
  SwimlaneType,
  TranscriptPageResponse,
} from "./contracts/index.ts";
import { executeCloseSwimlane } from "./custom-tools/close-swimlane.ts";
import { directSessionMessage } from "./custom-tools/manage-session.ts";
import { executeSetUpWorktree } from "./custom-tools/set-up-worktree.ts";
import { BLACKBOARD_PATH } from "./paths.ts";
import { createPiModelRuntime } from "./pi-auth.ts";
import { formatDatetimeBlock } from "./prompts/datetime.ts";
import type { FlitterbotTool } from "./swimlanes/flitterbot-extension.ts";
import { formatPromptWithContext } from "./swimlanes/format-prompt.ts";
import {
  formatSwimlanePrompt,
  resolveTmuxBootstrapMessage,
  stripInjectedDatetimeBlocks,
} from "./swimlanes/format-swimlane-prompt.ts";
import type { ForkSource } from "./swimlanes/session-file.ts";
import { stripSwimlaneNamePrefix } from "./swimlanes/strip-name-prefix.ts";
import { type ManagedSwimlane, SwimlaneManager } from "./swimlanes/swimlane-manager.ts";
import type { QueueItem, QueueSource } from "./swimlanes/turn-queue.ts";
import {
  clearWorktreePathIfStale,
  shouldReconcileWorktreeOnRecovery,
} from "./swimlanes/worktree-link.ts";
import { fireAndForgetPeriodicTaskSync } from "./tasks/periodic-sync.ts";
import { killTmuxSession } from "./tmux-sessions/tmux.ts";
import { readTranscriptPage } from "./transcript/transcript.ts";
import { sendDaemonCommand } from "./whatsapp/ipc.ts";
import { loadWhatsAppConfig } from "./whatsapp/load-config.ts";
import { getWhatsAppStatusSignalPath } from "./whatsapp/paths.ts";
import {
  getDaemonStatus,
  startDaemonProcess,
  stopDaemonProcess,
  waitForDaemonReady,
} from "./whatsapp/process.ts";
import { type WebSocketClient, WebSocketHub } from "./ws/hub.ts";

type EnqueueInput = {
  text: string;
  source: QueueSource;
  metadata?: MessageMetadata;
  webClientId?: string;
  images?: Array<{ data: string; mimeType: string }>;
  serverMessageId?: string;
  targetSwimlaneId?: string;
};

const ACCEPTED_HOOK_EVENTS = new Set(["session-start", "stop", "session-end"]);

export class ControlSurfaceRuntime {
  readonly blackboard: BlackboardDatabase;
  readonly runtimeInstanceId = crypto.randomUUID();
  readonly startedAt = Date.now();
  readonly wsHub: WebSocketHub;
  readonly swimlaneManager: SwimlaneManager;
  readonly providerAuth: ProviderAuthManager;
  server?: http.Server;
  private stopping = false;
  private maintenanceTimer?: NodeJS.Timeout;
  private readonly sessionReloads = new Map<string, Promise<void>>();
  private readonly compactionClaims = new WeakSet<ManagedSwimlane>();
  private whatsappStatusWatcher?: fs.FSWatcher;
  private whatsappStatusCache: {
    status: ControlSurfaceWhatsAppStatus;
    pid?: number;
    managedByControlSurface: true;
    requiresManualAuth?: boolean;
  } = {
    status: "stopped",
    managedByControlSurface: true,
  };
  get whatsappEnabled(): boolean {
    return this.config.whatsappEnabled;
  }

  config: FlitterbotConfig;

  constructor(config: FlitterbotConfig) {
    this.config = config;
    if (!config.whatsappEnabled) {
      this.whatsappStatusCache = { status: "disabled", managedByControlSurface: true };
    }
    this.blackboard = openBlackboard(BLACKBOARD_PATH);
    this.wsHub = new WebSocketHub(this.handleWebSocketMessage.bind(this));
    this.swimlaneManager = new SwimlaneManager(
      this.blackboard,
      this.wsHub,
      this.runtimeInstanceId,
      this.startedAt,
      this.processQueueItem.bind(this),
      this.log.bind(this),
      () => this.config,
    );
    this.providerAuth = new ProviderAuthManager(() => this.resolveModelRuntime());
  }

  async refreshConfig(): Promise<void> {
    this.config = await loadConfig();
  }

  attachServer(server: http.Server): void {
    this.server = server;
  }

  async resolveModelRuntime(): Promise<ModelRuntime> {
    return (
      this.swimlaneManager.getDefault()?.runtime?.services.modelRuntime ??
      createPiModelRuntime(this.config.controlSurfaceAgentDir)
    );
  }

  async start(): Promise<void> {
    this.ensurePidFile();
    await createPiModelRuntime(this.config.controlSurfaceAgentDir, {
      allowModelNetwork: true,
    });

    this.swimlaneManager.reconcileAllSwimlaneSessionFiles();

    const defaultUser = (await loadWhatsAppConfig()).defaultUser;
    if (this.config.wipeStreamsOnStart) {
      const closed = deleteClosedSwimlanes(this.blackboard);
      if (closed > 0)
        this.log(`wiped ${closed} closed swimlane(s) on startup (wipeStreamsOnStart=true)`);
    }

    const primary = await this.swimlaneManager.createDefault(
      (id) => this.createCustomTools("default", id),
      defaultUser ?? null,
    );
    fireAndForgetPeriodicTaskSync(this.config, this.log.bind(this));

    const openSwimlanes = listOpenSwimlanes(this.blackboard);
    for (const row of openSwimlanes) {
      if (row.id === primary.swimlaneId) continue;
      try {
        this.swimlaneManager.rehydrateSwimlane(row);
      } catch (error) {
        this.log(
          `leaving swimlane "${row.name}" (${row.id}) dormant: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (openSwimlanes.length > 1) {
      this.log(`rehydrated ${openSwimlanes.length - 1} persisted swimlane(s)`);
    }
    await this.ensureWhatsAppUserDefaultSwimlanes();

    await this.ensureWhatsAppDaemon();
    await this.refreshWhatsAppStatus();
    this.watchWhatsAppStatusSignal();
    this.startMaintenanceLoop();
    clearAllHealthFlags(this.blackboard);
    this.log(
      `runtime started on ${this.config.controlSurfaceHost}:${this.config.controlSurfacePort}`,
    );

    this.enqueueDefaultAgentFirstMessage("startup");
  }

  async stop(reason: string = "shutdown", _crash: boolean = false): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.log(`runtime stopping: ${reason}`);
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    this.unwatchWhatsAppStatusSignal();
    this.providerAuth.stop();
    await this.swimlaneManager.disposeAll();
    try {
      await this.stopWhatsAppDaemon();
      await this.refreshWhatsAppStatus();
    } catch {}
    try {
      this.wsHub.closeAll();
    } catch {}
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    try {
      if (fs.existsSync(this.config.controlSurfacePidPath))
        fs.unlinkSync(this.config.controlSurfacePidPath);
    } catch {}
    this.blackboard.close();
    const { destroyAll: destroyAllFileFinders } = await import("./file-finder/manager.ts");
    destroyAllFileFinders();
  }

  private enqueueDefaultAgentFirstMessage(via: "startup" | "clear"): void {
    if (!this.config.defaultAgentFirstMessage.trim()) return;
    this.enqueue({
      text: this.config.defaultAgentFirstMessage,
      source: "init",
      metadata: { via },
    });
  }

  enqueue(
    input: EnqueueInput,
  ):
    | { ok: true; item: QueueItem }
    | { ok: true; cleared: true }
    | { ok: true; reloaded: true }
    | { ok: true; compacted: true }
    | { ok: true; forked: true } {
    input.text = input.text.trim();

    if (input.text === "/clear") {
      const targetSwimlaneId = input.targetSwimlaneId?.trim();
      const defaultSwimlaneId = this.swimlaneManager.getDefault()?.swimlaneId;
      const targetsDefaultSession =
        (!input.metadata?.swimlane_id && !targetSwimlaneId) ||
        (!!targetSwimlaneId && targetSwimlaneId === defaultSwimlaneId);
      if (targetsDefaultSession) {
        this.log("/clear: replacing default swimlane");
        void loadWhatsAppConfig()
          .then(({ defaultUser }) =>
            this.swimlaneManager.resetDefault(
              (id) => this.createCustomTools("default", id),
              defaultUser ?? null,
            ),
          )
          .then((replacement) => {
            this.announceSwimlaneCreation(replacement);
            fireAndForgetPeriodicTaskSync(this.config, this.log.bind(this));
            this.enqueueDefaultAgentFirstMessage("clear");
          })
          .catch((error) => {
            this.log(
              `/clear reset failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
        return { ok: true, cleared: true };
      }
      throw new Error("/clear is only available for the primary default swimlane");
    }

    if (input.text === "/reload") {
      void this.reloadIdleSessions().catch((error) => {
        this.log(`/reload failed: ${error instanceof Error ? error.message : String(error)}`);
      });
      return { ok: true, reloaded: true };
    }

    if (input.text === "/compact" || input.text.startsWith("/compact ")) {
      const customInstructions = input.text.startsWith("/compact ")
        ? input.text.slice("/compact ".length).trim()
        : undefined;
      const swimlaneId = this.resolveSwimlaneTarget(input.targetSwimlaneId, input.metadata);
      this.log(`/compact: compacting session ${swimlaneId ?? "<none>"}`);
      void (async () => {
        try {
          if (!swimlaneId) throw new Error("No pi session available to compact");
          await this.compactSwimlane(swimlaneId, customInstructions);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.log(`/compact failed: ${message}`);
          this.wsHub.broadcast({
            type: "error",
            message: `Compact failed: ${message}`,
            ...(swimlaneId ? { swimlaneId } : {}),
          });
        }
      })();
      return { ok: true, compacted: true };
    }

    if (input.text === "/fork") {
      const swimlaneId = this.resolveSwimlaneTarget(input.targetSwimlaneId, input.metadata);
      this.log(`/fork: forking session ${swimlaneId ?? "<none>"}`);
      void (async () => {
        try {
          if (!swimlaneId) throw new Error("No pi session available to fork");
          await this.forkSwimlane(swimlaneId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.log(`/fork failed: ${message}`);
          this.wsHub.broadcast({ type: "error", message: `Fork failed: ${message}` });
        }
      })();
      return { ok: true, forked: true };
    }

    const images = input.images?.map((img) => ({
      type: "image" as const,
      data: img.data,
      mimeType: img.mimeType,
    }));
    const messageUuid = input.serverMessageId ?? crypto.randomUUID();
    const sender: "user" | "system" =
      input.source === "web" || input.source === "whatsapp" ? "user" : "system";
    const item: QueueItem = {
      id: crypto.randomUUID(),
      source: input.source,
      sender,
      text: input.text,
      metadata: input.metadata,
      receivedAt: new Date().toISOString(),
      webClientId: input.webClientId,
      images: images?.length ? images : undefined,
      serverMessageId: messageUuid,
    };

    const target = this.resolveTargetSession(input, item);
    if (!target) throw new Error("No target session available");
    target.queue.assertAccepting();

    persistInboundMessage(this.blackboard, {
      id: messageUuid,
      source: item.source,
      content: input.text,
      sender: "user",
      swimlaneId: target.swimlaneId,
      metadata: input.metadata,
    });

    target.queue.enqueue(item);
    this.log(
      `enqueued ${item.source} item ${item.id} → ${target.type} swimlane=${target.swimlaneId}`,
    );

    return { ok: true, item };
  }

  handleHook(eventName: string, payload: ClaudeHookPayload): HookResponse {
    const normalized = eventName.toLowerCase();
    if (!ACCEPTED_HOOK_EVENTS.has(normalized)) {
      this.log(`hook ${eventName}: filtered, unknown event`);
      return { ok: true, filtered: true };
    }

    const sessionId = pickString(payload, ["session_id", "sessionId"]);
    if (!sessionId) {
      this.log(`hook ${normalized}: filtered, no session_id in payload`);
      return { ok: true, filtered: true };
    }

    if (normalized === "session-start") {
      const agentManaged = payload.agent_managed === true || payload.agent_managed === 1;
      if (!agentManaged) return { ok: true, filtered: true };
      const cwd = pickString(payload, ["cwd"]);
      const swimlaneIdValue = pickString(payload, ["swimlane_id"]);
      let terminateStartedSession = !swimlaneIdValue;
      if (swimlaneIdValue) {
        try {
          this.swimlaneManager.assertDownstreamSessionStartAdmission(swimlaneIdValue);
        } catch (error) {
          terminateStartedSession = true;
          this.log(
            `hook session-start terminating for swimlane ${swimlaneIdValue}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const tmuxSession = pickString(payload, [
        "tmux_session",
        "tmuxSession",
        "FLITTERBOT_TMUX_SESSION",
      ]);
      insertSession(this.blackboard, {
        session_id: sessionId,
        cwd,
        model: pickString(payload, ["model"]),
        permission_mode: pickString(payload, ["permission_mode", "permissionMode"]),
        source: pickString(payload, ["source"]),
        transcript_path: pickString(payload, ["transcript_path", "transcriptPath"]),
        agent_managed: agentManaged,
        tmux_session: tmuxSession,
        task_description: pickString(payload, [
          "task_description",
          "taskDescription",
          "FLITTERBOT_TASK_DESCRIPTION",
        ]),
        todoist_task_id: pickString(payload, [
          "todoist_task_id",
          "todoistTaskId",
          "FLITTERBOT_TODOIST_TASK_ID",
        ]),
        swimlane_id: swimlaneIdValue,
      });
      if (swimlaneIdValue) {
        this.wsHub.broadcast({
          type: "sessions_changed",
          swimlaneId: swimlaneIdValue,
          reason: "registered",
        });
      }
      if (terminateStartedSession) {
        void (async () => {
          try {
            if (tmuxSession) await killTmuxSession(tmuxSession);
            markSessionEnded(this.blackboard, sessionId, "swimlane_closing");
            if (swimlaneIdValue) {
              this.wsHub.broadcast({
                type: "sessions_changed",
                swimlaneId: swimlaneIdValue,
                reason: "ended",
              });
            }
          } catch (error) {
            this.log(
              `failed to terminate late session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        })();
      }
    } else {
      const known = getSessionById(this.blackboard, sessionId);
      if (!known) return { ok: true, filtered: true };

      if (normalized === "stop") {
        updateSessionStop(this.blackboard, sessionId);
        const stoppedSession = getSessionById(this.blackboard, sessionId);
        if (stoppedSession?.swimlaneId) {
          this.wsHub.broadcast({
            type: "sessions_changed",
            swimlaneId: stoppedSession.swimlaneId,
            reason: "stopped",
          });
        }
      } else if (normalized === "session-end") {
        const reason =
          pickString(payload, ["reason", "stop_reason", "session_end_reason"]) || "ended";
        const endingSession = getSessionById(this.blackboard, sessionId);
        markSessionEnded(this.blackboard, sessionId, reason);
        if (endingSession?.swimlaneId) {
          this.wsHub.broadcast({
            type: "sessions_changed",
            swimlaneId: endingSession.swimlaneId,
            reason: "ended",
          });
        }
      }
    }

    if (normalized !== "stop") {
      return { ok: true, bookkeeping: true };
    }

    const lastAssistantText = pickString(payload, [
      "last_assistant_message",
      "lastAssistantMessage",
    ]);
    if (lastAssistantText) {
      payload.lastAssistantText = lastAssistantText;
    }

    const ccSession = getSessionById(this.blackboard, sessionId);
    const targetQueue = ccSession?.swimlaneId
      ? this.swimlaneManager.get(ccSession.swimlaneId)
      : undefined;
    if (!targetQueue) {
      this.log(`hook: no active parent swimlane found for session_id=${sessionId}`);
      return { ok: true, filtered: true };
    }

    const metadata = { ...payload, event: normalized, swimlane_id: targetQueue.swimlaneId };
    const text = formatHookMessage(normalized, metadata);
    const hookItem: QueueItem = {
      id: crypto.randomUUID(),
      source: "hook",
      sender: "system",
      text,
      metadata,
      receivedAt: new Date().toISOString(),
    };

    targetQueue.queue.assertAccepting();
    try {
      const persisted = persistInboundMessage(this.blackboard, {
        source: "hook",
        content: text,
        sender: "system",
        swimlaneId: targetQueue.swimlaneId,
        metadata,
      });
      hookItem.serverMessageId = persisted.id;
    } catch (error) {
      this.log(`message persist failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    targetQueue.queue.enqueue(hookItem);
    this.log(`hook stop: session_id=${sessionId} → swimlane ${targetQueue.swimlaneId}`);
    return { ok: true };
  }

  private toSwimlaneModelInfo(modelInfo: {
    provider: string;
    id: string;
    thinkingLevel?: SwimlaneModelInfo["thinkingLevel"];
  }): SwimlaneModelInfo {
    return {
      id: resolveModelEntryId(this.config, modelInfo.provider, modelInfo.id),
      provider: modelInfo.provider,
      modelId: modelInfo.id,
      thinkingLevel: modelInfo.thinkingLevel,
    };
  }

  requestSwimlaneModelChange(
    swimlaneId: string,
    change: { modelId: string } | { thinkingLevel: ModelThinkingLevel },
  ): void {
    const managed = this.swimlaneManager.get(swimlaneId);
    if (!managed) throw new Error(`Pi session not found: ${swimlaneId}`);

    const isModelChange = "modelId" in change;
    if (isModelChange) resolveModelEntry(this.config, change.modelId);
    const request = isModelChange ? { id: change.modelId } : { level: change.thinkingLevel };
    const label = isModelChange ? "Model" : "Thinking level";
    const clearPending = () => {
      if (isModelChange) {
        if (managed.pendingModelRequest === request) managed.pendingModelRequest = undefined;
      } else if (managed.pendingThinkingRequest === request) {
        managed.pendingThinkingRequest = undefined;
      }
      this.broadcastStatusChanged("swimlane");
    };
    const reportError = (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`${label.toLowerCase()} change failed for ${swimlaneId}: ${message}`);
      this.wsHub.broadcast({
        type: "error",
        swimlaneId,
        message: `${label} change failed: ${message}`,
      });
      clearPending();
    };

    if (isModelChange) managed.pendingModelRequest = request as { id: string };
    else managed.pendingThinkingRequest = request as { level: ModelThinkingLevel };
    try {
      managed.queue.runAfterDrain(
        async () => {
          try {
            if (this.swimlaneManager.get(swimlaneId) !== managed) {
              throw new Error("Pi session changed before model update");
            }
            if (managed.closeRequested) throw new Error("Pi session is closing");
            const apply = (active: ManagedSwimlane) =>
              isModelChange
                ? this.setManagedSwimlaneModel(active, change.modelId)
                : this.setManagedSwimlaneThinkingLevel(active, change.thinkingLevel);
            await this.swimlaneManager.withActiveOperation(
              { swimlaneId },
              this.createSwimlaneTools(swimlaneId),
              apply,
            );
            clearPending();
          } catch (error) {
            reportError(error);
          }
        },
        () => reportError(new Error("Pi session closed before model update")),
      );
      this.broadcastStatusChanged("swimlane");
    } catch (error) {
      clearPending();
      throw error;
    }
  }

  private async setManagedSwimlaneModel(
    managed: ManagedSwimlane,
    modelId: string,
  ): Promise<SwimlaneModelInfo> {
    const swimlaneId = managed.swimlaneId;
    const session = managed.runtime?.session;
    if (!session) {
      throw new Error(`Pi session is not active: ${swimlaneId}`);
    }

    const modelEntry = resolveModelEntry(this.config, modelId);
    const isDefaultSession = this.swimlaneManager.getDefault()?.swimlaneId === swimlaneId;
    if (
      managed.modelInfo.provider === modelEntry.provider &&
      managed.modelInfo.id === modelEntry.modelId
    ) {
      managed.modelInfo.entryId = modelEntry.id;
      persistSwimlaneModel(
        this.blackboard,
        managed.swimlaneId,
        managed.modelInfo.provider,
        managed.modelInfo.id,
        managed.modelInfo.thinkingLevel,
      );
      if (isDefaultSession) await this.persistDefaultModel(modelId);
      return this.toSwimlaneModelInfo(managed.modelInfo);
    }

    const model = session.modelRuntime.getModel(modelEntry.provider, modelEntry.modelId);
    if (!model) {
      throw new Error(
        `Unable to resolve Pi model: provider=${modelEntry.provider} modelId=${modelEntry.modelId}. ` +
          `Not in the built-in catalog or ~/.flitterbot/control-surface/agent/models.json.`,
      );
    }

    await session.setModel(model);
    const currentModel = session.model;
    if (!currentModel) {
      throw new Error(`Pi session has no current model after switch: ${swimlaneId}`);
    }

    managed.modelInfo = {
      provider: currentModel.provider,
      id: currentModel.id,
      entryId: resolveModelEntryId(this.config, currentModel.provider, currentModel.id),
      thinkingLevel: session.thinkingLevel,
    };
    persistSwimlaneModel(
      this.blackboard,
      managed.swimlaneId,
      managed.modelInfo.provider,
      managed.modelInfo.id,
      managed.modelInfo.thinkingLevel,
    );
    this.broadcastStatusChanged("swimlane");
    this.log(
      `pi-session model switched: ${managed.swimlaneId} → ${managed.modelInfo.provider}/${managed.modelInfo.id}`,
    );

    if (isDefaultSession) {
      await this.persistDefaultModel(modelId);
      return this.setManagedSwimlaneThinkingLevel(
        managed,
        modelEntry.thinkingLevel ?? this.config.defaultThinkingLevel,
      );
    }

    return this.toSwimlaneModelInfo(managed.modelInfo);
  }

  private async persistDefaultModel(modelId: string): Promise<void> {
    await updateConfiguration("runtime-config", (current) => ({
      ...current,
      defaultModel: modelId,
    }));
    await this.refreshConfig();
    this.log(`models: defaultModel set to ${modelId}`);
  }

  private async setManagedSwimlaneThinkingLevel(
    managed: ManagedSwimlane,
    thinkingLevel: ModelThinkingLevel,
  ): Promise<SwimlaneModelInfo> {
    const swimlaneId = managed.swimlaneId;
    const session = managed.runtime?.session;
    if (!session) {
      throw new Error(`Pi session is not active: ${swimlaneId}`);
    }

    session.setThinkingLevel(thinkingLevel);
    const currentThinkingLevel = session.thinkingLevel;
    const currentModel = session.model;
    if (!currentModel) {
      throw new Error(`Pi session has no current model after thinking-level switch: ${swimlaneId}`);
    }

    managed.modelInfo = {
      provider: currentModel.provider,
      id: currentModel.id,
      entryId: resolveModelEntryId(this.config, currentModel.provider, currentModel.id),
      thinkingLevel: currentThinkingLevel,
    };
    persistSwimlaneModel(
      this.blackboard,
      managed.swimlaneId,
      managed.modelInfo.provider,
      managed.modelInfo.id,
      managed.modelInfo.thinkingLevel,
    );
    this.broadcastStatusChanged("swimlane");
    this.log(
      `pi-session thinking level switched: ${managed.swimlaneId} → ${managed.modelInfo.thinkingLevel}`,
    );

    if (this.swimlaneManager.getDefault()?.swimlaneId === swimlaneId) {
      await updateConfiguration("runtime-config", (current) => ({
        ...current,
        defaultThinkingLevel: thinkingLevel,
      }));
      await this.refreshConfig();
      this.log(`models: defaultThinkingLevel set to ${thinkingLevel}`);
    }

    return this.toSwimlaneModelInfo(managed.modelInfo);
  }

  getStatus(): StatusResponse {
    const whatsapp = this.getWhatsAppStatusSnapshot();
    const downstreamCounts = new Map<string, number>();
    for (const session of this.getSessionList()) {
      if (session.swimlaneId) {
        downstreamCounts.set(
          session.swimlaneId,
          (downstreamCounts.get(session.swimlaneId) ?? 0) + 1,
        );
      }
    }
    const rows = [
      ...listOpenSwimlanes(this.blackboard),
      ...listRecentlyClosedSwimlanes(this.blackboard),
    ];

    return {
      ok: true,
      pid: process.pid,
      uptime: Math.floor((Date.now() - this.startedAt) / 1000),
      defaultSwimlaneId: this.swimlaneManager.getDefault()?.swimlaneId ?? null,
      whatsapp: {
        status: whatsapp.status,
        pid: whatsapp.pid ?? null,
        managedByControlSurface: whatsapp.managedByControlSurface,
        requiresManualAuth: whatsapp.requiresManualAuth,
      },
      blackboard: pingBlackboard(this.blackboard) ? "ok" : "error",
      swimlanes: rows.map((row) => {
        const managed = this.swimlaneManager.get(row.id);
        const snapshot = managed?.state.getSnapshot();
        const model = managed
          ? this.toSwimlaneModelInfo(managed.modelInfo)
          : row.model_provider && row.model_id
            ? {
                id: resolveModelEntryId(this.config, row.model_provider, row.model_id),
                provider: row.model_provider,
                modelId: row.model_id,
                thinkingLevel: (row.thinking_level ?? undefined) as ModelThinkingLevel | undefined,
              }
            : undefined;
        return {
          id: row.id,
          name: row.name,
          type: row.type,
          status: row.status,
          sessionFile: row.session_file,
          messageCount: managed?.runtime?.session.messages.length ?? snapshot?.messageCount ?? 0,
          lastPromptAt: row.last_prompt_at,
          busy: managed?.runtime?.session.isStreaming ?? snapshot?.busy ?? false,
          isCompacting: managed?.runtime?.session.isCompacting ?? false,
          model,
          pendingModelId: managed?.pendingModelRequest?.id,
          pendingThinkingLevel: managed?.pendingThinkingRequest?.level,
          cwd: row.cwd,
          repoPath: row.repo_path,
          worktreePath: row.worktree_path,
          baseBranch: row.base_branch,
          pinned: Boolean(row.pinned),
          userId: row.user_id,
          sortOrder: row.sort_order,
          downstreamSessionCount: downstreamCounts.get(row.id) ?? 0,
          createdAt: row.created_at,
          closedAt: row.closed_at,
          closeReason: row.close_reason,
        };
      }),
      shortcuts: this.config.shortcuts,
    };
  }

  async setSwimlanePinned(
    swimlaneId: string,
    pinned: boolean,
  ): Promise<{ id: string; pinned: boolean }> {
    const result = await this.swimlaneManager.setPinned({ swimlaneId }, pinned);
    return { id: result.swimlaneId, pinned: result.pinned };
  }

  renameSwimlane(swimlaneId: string, name: string): { id: string; name: string } {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("name must not be empty");
    }
    const swimlane = setSwimlaneName(this.blackboard, swimlaneId, trimmed);
    if (!swimlane) {
      throw new Error(`Swimlane not found: ${swimlaneId}`);
    }
    this.wsHub.broadcast({
      type: "swimlanes_changed",
      reason: "renamed",
      swimlaneId,
      swimlaneName: swimlane.name,
    });
    return { id: swimlaneId, name: swimlane.name };
  }

  async closeSwimlane(swimlaneId: string): Promise<{ id: string }> {
    await this.swimlaneManager.closeSwimlane({ swimlaneId }, async () => {
      const prepared = await executeCloseSwimlane(
        this.blackboard,
        swimlaneId,
        "noop",
        "closing: noop close from context menu",
      );
      if (!prepared.ok) throw new Error(prepared.message);
      return prepared;
    });
    return { id: swimlaneId };
  }

  getSessionList(): SessionListItem[] {
    return listSessions(this.blackboard);
  }

  async getTranscript(
    sessionId: string,
    cursor?: string,
    limit: number = 50,
  ): Promise<TranscriptPageResponse> {
    const session = getSessionById(this.blackboard, sessionId);
    if (!session?.transcriptPath) {
      return {
        sessionId,
        transcriptPath: null,
        oldestFirst: true as const,
        items: [],
      };
    }
    return readTranscriptPage(sessionId, session.transcriptPath, cursor ?? "0", limit);
  }

  async directSessionMessage(
    sessionId: string,
    text: string,
  ): Promise<DirectSessionMessageResponse> {
    return directSessionMessage(this, sessionId, text);
  }

  async startWhatsAppDaemon(): Promise<RuntimeWhatsAppControlResponse> {
    if (!this.whatsappEnabled) {
      return { ok: false, status: "disabled", managedByControlSurface: true };
    }
    const existing = await getDaemonStatus();
    if (existing) {
      this.whatsappStatusCache = this.mapDaemonStatus(existing);
      return { ok: true, ...this.whatsappStatusCache };
    }
    await startDaemonProcess();
    const daemon = await waitForDaemonReady();
    this.whatsappStatusCache = this.mapDaemonStatus(daemon);
    this.watchWhatsAppStatusSignal();
    this.broadcastStatusChanged("whatsapp");
    return { ok: true, ...this.whatsappStatusCache };
  }

  async stopWhatsAppDaemon(): Promise<RuntimeWhatsAppControlResponse> {
    if (!this.whatsappEnabled) {
      return { ok: false, status: "disabled", managedByControlSurface: true };
    }
    const daemon = await stopDaemonProcess();
    this.whatsappStatusCache = this.mapDaemonStatus(daemon);
    this.broadcastStatusChanged("whatsapp");
    return { ok: true, ...this.whatsappStatusCache };
  }

  handleUpgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer | undefined): boolean {
    return this.wsHub.handleUpgrade(req, socket, head, this.config.controlSurfaceToken);
  }

  private static readonly DATETIME_INJECTION_INTERVAL_MS = 60 * 60 * 1000;

  private prepareDatetimeInjection(
    swimlaneId: string,
    text: string,
  ): { text: string; reportedAt?: string } {
    const lastReportedAt = getSwimlaneById(this.blackboard, swimlaneId)?.last_datetime_reported_at;
    const now = Date.now();
    const lastMs = lastReportedAt ? new Date(lastReportedAt).getTime() : 0;
    if (now - lastMs < ControlSurfaceRuntime.DATETIME_INJECTION_INTERVAL_MS) {
      return { text };
    }

    return {
      text: `${text}\n\n${formatDatetimeBlock()}`,
      reportedAt: new Date(now).toISOString(),
    };
  }

  private recordDatetimeInjection(swimlaneId: string, reportedAt?: string): void {
    if (!reportedAt) return;
    try {
      touchSwimlaneDatetime(this.blackboard, swimlaneId, reportedAt);
    } catch (error) {
      this.log(
        `failed to persist datetime injection for ${swimlaneId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private resolveTargetSession(input: EnqueueInput, _item: QueueItem): ManagedSwimlane | undefined {
    const meta = input.metadata;

    if (input.targetSwimlaneId) {
      return this.swimlaneManager.get(input.targetSwimlaneId);
    }

    if (input.source === "cron") {
      return this.swimlaneManager.getDefault();
    }

    const swimlaneId = meta?.swimlane_id as string | undefined;
    if (swimlaneId && meta?.router_action === "matched") {
      return this.swimlaneManager.get(swimlaneId);
    }

    return this.swimlaneManager.getDefault();
  }

  private async processQueueItem(
    managed: ManagedSwimlane,
    item: QueueItem,
    steered = false,
    onAccepted?: () => void,
  ): Promise<void> {
    if (steered) return this.steerQueueItem(managed, item);

    await this.sessionReloads.get(managed.swimlaneId);
    if (!managed.runtime) {
      this.log(`activating dormant swimlane ${managed.swimlaneId}`);
      await this.swimlaneManager.activateSwimlane(
        managed,
        this.createSwimlaneTools(managed.swimlaneId),
      );
    }

    const session = managed.runtime?.session;
    if (!session) throw new Error("pi session not initialized");

    const swimlaneId = session.sessionId;
    const datetimeInjection =
      item.source === "web" || item.source === "whatsapp"
        ? this.prepareDatetimeInjection(swimlaneId, item.text)
        : { text: item.text };
    const itemRemoteJid = extractRemoteJid(item.metadata);

    this.log(
      `processing queue item ${item.id} source=${item.source} type=${managed.type} swimlane=${managed.swimlaneId} text=${item.text.slice(0, 80)}...`,
    );

    managed.pendingAssistantMessage = undefined;
    const promptText = formatPromptWithContext({ ...item, text: datetimeInjection.text });
    let promptAccepted = false;
    const acceptPrompt = () => {
      if (promptAccepted) return;
      promptAccepted = true;
      const promptAt = managed.state.notePrompt(session.messages.length);
      touchSwimlanePrompt(this.blackboard, swimlaneId, promptAt);
      this.broadcastStatusChanged("swimlane");
      onAccepted?.();
      this.recordDatetimeInjection(swimlaneId, datetimeInjection.reportedAt);
    };

    await this.deliverQueueItem(session, item, promptText, acceptPrompt);
    acceptPrompt();

    this.log(`queue item ${item.id} prompt settled, messages=${session.messages.length}`);
    managed.state.noteEvent(session.messages.length);

    const pendingSurface = takePendingAssistantMessage(managed);
    const finalText = pendingSurface?.content.trim();
    if (pendingSurface && finalText) {
      const finalMessageId = pendingSurface.id;

      let persistedId: string | undefined;
      try {
        const row = persistOutboundMessage(this.blackboard, {
          id: finalMessageId,
          source: "swimlane_outbound",
          content: finalText,
          swimlaneId: managed.swimlaneId,
        });
        persistedId = row.id;
      } catch (error) {
        this.log(
          `outbound message persist failed (len=${finalText.length}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      if (pendingSurface && persistedId) {
        const surfacedPayload: SwimlaneSurfacedWebSocketEvent = {
          type: "swimlane_surfaced",
          message: pendingSurface,
          swimlaneId: managed.swimlaneId,
          swimlaneName: pendingSurface.swimlaneName,
        };
        this.wsHub.broadcast(surfacedPayload);
      }

      const surfaceText = managed.swimlaneName
        ? `*[${managed.swimlaneName}]* ${finalText}`
        : finalText;

      const MAX_WHATSAPP_LENGTH = 60_000;
      const waText =
        surfaceText.length > MAX_WHATSAPP_LENGTH
          ? `${surfaceText.slice(0, MAX_WHATSAPP_LENGTH)}\n\n[...truncated — full response available in web client]`
          : surfaceText;

      try {
        const targetUserId =
          getSwimlaneById(this.blackboard, managed.swimlaneId)?.user_id ??
          metadataString(item.metadata, "whatsapp_user_id");
        await this.sendWhatsAppCommand({
          command: "send",
          text: waText,
          contextRef: undefined,
          ...(targetUserId ? { targetUserId } : { remoteJid: itemRemoteJid }),
        });
      } catch (error) {
        this.log(
          `auto-surface to WhatsApp failed (len=${surfaceText.length}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async steerQueueItem(managed: ManagedSwimlane, item: QueueItem): Promise<void> {
    const session = managed.runtime?.session;
    if (!session?.isStreaming) throw new Error("pi session is not available for steering");

    const datetimeInjection =
      item.source === "web" || item.source === "whatsapp"
        ? this.prepareDatetimeInjection(session.sessionId, item.text)
        : { text: item.text };
    if (item.source !== "hook") managed.state.addSteeredItem(item);
    try {
      const text = formatPromptWithContext({ ...item, text: datetimeInjection.text });
      if (item.source === "hook") {
        const content = item.images?.length
          ? [{ type: "text" as const, text }, ...item.images]
          : text;
        await session.sendCustomMessage(
          {
            customType: "flitterbot-hook",
            content,
            display: true,
            details: { queueItemId: item.id, metadata: item.metadata },
          },
          { deliverAs: "steer", triggerTurn: true },
        );
      } else {
        await session.steer(text, item.images);
      }
      this.recordDatetimeInjection(session.sessionId, datetimeInjection.reportedAt);
      this.log(`queue item ${item.id} admitted as steering guidance`);
    } catch (error) {
      managed.state.removeSteeredItem(item);
      throw error;
    }
  }

  private deliverQueueItem(
    session: AgentSession,
    item: QueueItem,
    text: string,
    onAccepted?: () => void,
  ): Promise<void> {
    if (item.source !== "hook") {
      return session.prompt(text, {
        streamingBehavior: "steer",
        images: item.images,
        preflightResult: (success) => {
          if (success) onAccepted?.();
        },
      });
    }
    const content = item.images?.length ? [{ type: "text" as const, text }, ...item.images] : text;
    onAccepted?.();
    return session.sendCustomMessage(
      {
        customType: "flitterbot-hook",
        content,
        display: true,
        details: { queueItemId: item.id, metadata: item.metadata },
      },
      { deliverAs: "steer", triggerTurn: true },
    );
  }

  private announceSwimlaneCreation(managed: ManagedSwimlane): void {
    try {
      this.wsHub.broadcast({
        type: "swimlanes_changed",
        reason: "created",
        swimlaneId: managed.swimlaneId,
        swimlaneName: managed.swimlaneName,
      });
    } catch (error) {
      this.log(`Failed to announce created swimlane ${managed.swimlaneId}: ${error}`);
    }
  }

  private async createSwimlaneWithSession(opts: {
    name: string;
    cwd: string;
    type?: SwimlaneType;
    userId?: string;
    repoPath?: string;
    worktreePath?: string;
    baseBranch?: string;
    fork?: ForkSource;
  }): Promise<
    | { ok: true; id: string; name: string; managed: ManagedSwimlane }
    | { ok: false; id: null; name: string; spawnError: Error }
  > {
    if (!fs.existsSync(opts.cwd)) {
      throw new Error(`cwd path "${opts.cwd}" does not exist`);
    }
    try {
      const type = opts.type ?? "orchestrator";
      const managed = await this.swimlaneManager.create(type, {
        name: opts.name,
        cwd: opts.cwd,
        userId: opts.userId,
        repoPath: opts.repoPath ?? opts.cwd,
        worktreePath: opts.worktreePath,
        baseBranch: opts.baseBranch,
        fork: opts.fork,
        customTools: (id) => this.createCustomTools(type, id),
      });
      this.announceSwimlaneCreation(managed);
      return { ok: true, id: managed.swimlaneId, name: managed.swimlaneName, managed };
    } catch (error) {
      const spawnError = error instanceof Error ? error : new Error(String(error));
      return { ok: false, id: null, name: opts.name, spawnError };
    }
  }

  async createSwimlaneProgrammatic(input?: CreateSwimlaneRequest): Promise<{
    id: string;
    name: string;
    warning?: string;
  }> {
    let name = input?.name ?? "";
    if (!name) {
      for (let i = 0; i < 5; i++) {
        const candidate = `scratch-${crypto.randomBytes(3).toString("hex")}`;
        if (!getSwimlaneByName(this.blackboard, candidate)) {
          name = candidate;
          break;
        }
      }
      if (!name) throw new Error("Failed to generate unique swimlane name");
    }

    const effectiveCwd = input?.cwd ?? this.config.projectsDir;
    this.log(`programmatic swimlane create requested name="${name}" cwd=${effectiveCwd}`);

    const source = input?.sourceSwimlaneId
      ? getSwimlaneById(this.blackboard, input.sourceSwimlaneId)
      : undefined;
    if (input?.sourceSwimlaneId && !source) throw new Error("Source swimlane not found");
    const userId = source?.user_id ?? (await loadWhatsAppConfig()).defaultUser ?? undefined;

    const result = await this.createSwimlaneWithSession({
      name,
      cwd: effectiveCwd,
      userId,
    });
    if (!result.ok) throw result.spawnError;

    let warning: string | undefined;
    if (input?.message) {
      try {
        result.managed.queue.enqueue({
          id: `swimlane-init-${result.id}`,
          text: this.swimlaneManager.buildSwimlanePrompt(
            input.message,
            result.name,
            result.id,
            undefined,
            resolveTmuxBootstrapMessage(this.config.tmuxEnabled, this.config.tmuxBootstrapMessage),
          ),
          source: "web",
          sender: "system",
          metadata: {
            swimlane_id: result.id,
            swimlane_name: result.name,
            ...(userId ? { whatsapp_user_id: userId } : {}),
          },
          receivedAt: new Date().toISOString(),
        });
      } catch (error) {
        warning = `Swimlane created, but its initial message was not queued: ${error instanceof Error ? error.message : String(error)}`;
        this.log(warning);
      }
    }

    this.log(`programmatic swimlane created "${result.name}" (${result.id})`);
    return {
      id: result.id,
      name: result.name,
      ...(warning ? { warning } : {}),
    };
  }

  async setSwimlaneCwd(swimlaneId: string, cwdInput: string): Promise<{ id: string; cwd: string }> {
    const cwd = this.resolveSwimlaneCwdInput(cwdInput);
    const stat = fs.statSync(cwd, { throwIfNoEntry: false });
    if (!stat?.isDirectory())
      throw new Error(`cwd path "${cwd}" does not exist or is not a directory`);

    const swimlane = getSwimlaneById(this.blackboard, swimlaneId);
    if (!swimlane) throw new Error("Swimlane not found");
    if (swimlane.status === "closed") throw new Error("Swimlane is closed");

    const managed = this.swimlaneManager.get(swimlaneId);
    if (!managed) throw new Error("No managed runtime for swimlane");
    if (managed.state.getSnapshot().busy)
      throw new Error("Cannot switch cwd while session is busy");
    if (managed.type !== "orchestrator")
      throw new Error("cwd switch is only supported for orchestrator swimlanes");
    await this.swimlaneManager.switchSwimlaneCwd(
      swimlaneId,
      cwd,
      this.createCustomTools("orchestrator", swimlaneId),
    );
    this.log(`swimlane cwd switched "${swimlane.name}" (${swimlaneId}) → ${cwd}`);
    return { id: swimlaneId, cwd };
  }

  private resolveSwimlaneCwdInput(input: string): string {
    const raw = input.trim().replace(/^@/, "");
    if (!raw) return path.resolve(this.config.projectsDir);
    const expanded = raw.startsWith("~")
      ? path.resolve(os.homedir(), raw === "~" ? "." : raw.slice(2))
      : path.isAbsolute(raw)
        ? path.resolve(raw)
        : path.resolve(this.config.projectsDir, raw);
    const rel = path.relative(os.homedir(), expanded);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error("cwd must stay under the home directory");
    }
    return expanded;
  }

  async reopenSwimlane(swimlaneId: string): Promise<{ id: string }> {
    const swimlane = getSwimlaneById(this.blackboard, swimlaneId);
    if (!swimlane) throw new Error("Swimlane not found");

    await this.swimlaneManager.reopenSwimlane({ swimlaneId });

    if (shouldReconcileWorktreeOnRecovery(swimlane.status)) {
      const reconciled = clearWorktreePathIfStale(this.blackboard, swimlane);
      if (reconciled.cleared) {
        this.log(
          `cleared stale worktree_path for reopened swimlane "${swimlane.name}" (${swimlaneId}): ${reconciled.previousPath} (${reconciled.reason})`,
        );
      }
    }

    this.log(
      `${swimlane.status === "closed" ? "reopened" : "recovered"} swimlane "${swimlane.name}" (${swimlaneId})`,
    );
    return { id: swimlaneId };
  }

  private async reloadIdleSessions(): Promise<void> {
    const sessions = this.swimlaneManager.list();
    let reloaded = 0;
    let skipped = 0;
    let failed = 0;

    for (const managed of sessions) {
      const swimlaneId = managed.swimlaneId;
      const session = managed.runtime?.session;
      const label = managed.swimlaneName ?? managed.type;
      if (
        !session ||
        this.sessionReloads.has(swimlaneId) ||
        managed.queue.isBusy() ||
        session.isStreaming ||
        session.isCompacting
      ) {
        skipped++;
        this.log(`/reload: skipped busy or dormant session ${managed.swimlaneId} (${label})`);
        continue;
      }

      const reload = this.swimlaneManager.withOperation({ swimlaneId }, async () => {
        const current = this.swimlaneManager.get(swimlaneId);
        if (current !== managed || !current.runtime) {
          throw new Error("Swimlane runtime changed before reload");
        }
        if (!current.queue.pause()) throw new Error("Swimlane is busy");
        try {
          await current.runtime.session.reload();
        } finally {
          current.queue.resume();
        }
      });
      const gate = reload.catch(() => {});
      this.sessionReloads.set(swimlaneId, gate);
      try {
        await reload;
        reloaded++;
      } catch (error) {
        failed++;
        this.log(
          `/reload: session ${swimlaneId} (${label}) failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        if (this.sessionReloads.get(swimlaneId) === gate) {
          this.sessionReloads.delete(swimlaneId);
        }
      }
    }

    this.log(`/reload: reloaded ${reloaded}, skipped ${skipped}, failed ${failed}`);
    if (reloaded > 0) this.wsHub.broadcast({ type: "resources_reloaded" });
  }

  private resolveSwimlaneTarget(
    targetSwimlaneId: string | undefined,
    metadata: MessageMetadata | undefined,
  ): string | undefined {
    if (targetSwimlaneId?.trim()) return targetSwimlaneId;
    if (typeof metadata?.swimlane_id === "string" && metadata.swimlane_id.trim()) {
      return this.swimlaneManager.get(metadata.swimlane_id)?.swimlaneId;
    }
    return this.swimlaneManager.getDefault()?.swimlaneId;
  }

  async compactSwimlane(
    swimlaneId: string,
    customInstructions?: string,
  ): Promise<{
    id: string;
    messageCount: number;
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
  }> {
    const managed = this.swimlaneManager.get(swimlaneId);
    if (!managed) throw new Error("Swimlane not found");
    return this.swimlaneManager.withActiveOperation(
      { swimlaneId },
      this.createSwimlaneTools(swimlaneId),
      (active) => this.compactClaimedPiSession(active, swimlaneId, customInstructions),
    );
  }

  private async compactClaimedPiSession(
    managed: ManagedSwimlane,
    swimlaneId: string,
    customInstructions?: string,
  ) {
    if (this.compactionClaims.has(managed)) throw new Error("Pi session is already compacting");
    this.compactionClaims.add(managed);
    try {
      return await this.compactManagedPiSession(managed, swimlaneId, customInstructions);
    } finally {
      this.compactionClaims.delete(managed);
    }
  }

  private async compactManagedPiSession(
    managed: ManagedSwimlane,
    swimlaneId: string,
    customInstructions?: string,
  ) {
    if (!managed.queue.pause()) throw new Error("Pi session is busy");
    try {
      const session = managed.runtime?.session;
      if (!session) throw new Error("Pi session failed to activate");
      if (session.isCompacting) throw new Error("Pi session is already compacting");
      if (session.isStreaming) throw new Error("Pi session is busy");
      const result: CompactionResult = await session.compact(
        customInstructions?.trim() || undefined,
      );
      const newCount = session.messages.length;
      managed.state.noteEvent(newCount);

      this.log(
        `compacted pi session ${swimlaneId} at entry ${result.firstKeptEntryId} (${result.tokensBefore} tokens before; messages now ${newCount})`,
      );
      return {
        id: swimlaneId,
        messageCount: newCount,
        summary: result.summary,
        firstKeptEntryId: result.firstKeptEntryId,
        tokensBefore: result.tokensBefore,
      };
    } finally {
      managed.queue.resume();
    }
  }

  async pruneSwimlaneHistory(
    swimlaneId: string,
    entryId: string,
  ): Promise<{ id: string; messageCount: number }> {
    const managed = this.swimlaneManager.get(swimlaneId);
    if (!managed) throw new Error("Swimlane not found");
    return this.swimlaneManager.withActiveOperation(
      { swimlaneId },
      this.createSwimlaneTools(swimlaneId),
      (active) => this.pruneManagedSwimlaneHistory(active, swimlaneId, entryId),
    );
  }

  private async pruneManagedSwimlaneHistory(
    managed: ManagedSwimlane,
    swimlaneId: string,
    entryId: string,
  ): Promise<{ id: string; messageCount: number }> {
    if (!managed.queue.pause()) throw new Error("Pi session is busy");
    try {
      const session = managed.runtime?.session;
      if (!session) throw new Error("Pi session failed to activate");

      const sessionManager = session.sessionManager;
      const target = sessionManager.getEntry(entryId);
      if (!target) throw new Error(`Session entry ${entryId} not found`);
      if (target.type !== "message" || target.message.role !== "user") {
        throw new Error(`Entry ${entryId} is not a user message (type=${target.type})`);
      }

      const navResult = await session.navigateTree(entryId);
      if (navResult.cancelled) {
        throw new Error("navigateTree cancelled (extension veto)");
      }

      sessionManager.appendCustomEntry("flitterbot:prune_anchor", {
        prunedEntryId: entryId,
        prunedAt: new Date().toISOString(),
      });

      const newCount = session.messages.length;
      managed.state.noteEvent(newCount);

      this.wsHub.broadcastHistoryCommit({
        type: "history_rewritten",
        swimlaneId,
        reason: "prune",
      });

      this.log(
        `pruned history for pi session ${swimlaneId} at entry ${entryId} (messages now ${newCount})`,
      );
      return { id: swimlaneId, messageCount: newCount };
    } finally {
      managed.queue.resume();
    }
  }

  async forkSwimlane(
    sourceSwimlaneId: string,
    entryId?: string,
  ): Promise<{ id: string; name: string }> {
    return this.swimlaneManager.withOperation({ swimlaneId: sourceSwimlaneId }, async () => {
      const managed = this.swimlaneManager.get(sourceSwimlaneId);
      if (!managed) throw new Error("Swimlane not found");
      if (!managed.queue.pause()) throw new Error("Pi session is busy");
      try {
        return await this.forkManagedSwimlaneWhilePaused(managed, entryId);
      } finally {
        managed.queue.resume();
      }
    });
  }

  private async forkManagedSwimlaneWhilePaused(
    managed: ManagedSwimlane,
    entryId?: string,
  ): Promise<{ id: string; name: string }> {
    const sourceSwimlaneId = managed.swimlaneId;
    const sourceSwimlane = getSwimlaneById(this.blackboard, sourceSwimlaneId);
    if (!sourceSwimlane || sourceSwimlane.status === "closed")
      throw new Error("Source swimlane not found");
    const sourceFile = sourceSwimlane.session_file;
    if (!sourceFile || sourceFile !== managed.state.getSnapshot().sessionFile) {
      throw new Error("Source session file is missing or changed");
    }
    const baseName = stripSwimlaneNamePrefix(sourceSwimlane.name);
    const cwd = sourceSwimlane.cwd;
    const result = await this.createSwimlaneWithSession({
      name: baseName,
      cwd,
      repoPath: sourceSwimlane.repo_path ?? cwd,
      ...(sourceSwimlane.worktree_path ? { worktreePath: sourceSwimlane.worktree_path } : {}),
      ...(sourceSwimlane.base_branch ? { baseBranch: sourceSwimlane.base_branch } : {}),
      userId: sourceSwimlane.user_id ?? undefined,
      fork: { file: sourceFile, id: sourceSwimlaneId, entryId },
    });
    if (!result.ok) throw result.spawnError;

    this.log(`forked swimlane "${sourceSwimlane.name}" \u2192 "${result.name}" (${result.id})`);
    return { id: result.id, name: result.name };
  }

  private async ensureWhatsAppUserDefaultSwimlanes(): Promise<void> {
    if (!this.whatsappEnabled) return;

    const config = await loadWhatsAppConfig();
    for (const userId of Object.keys(config.users)) {
      if (config.defaultUser === userId) continue;

      let swimlane = getLatestDefaultSwimlane(this.blackboard, userId);
      if (swimlane?.status === "closed") {
        await this.reopenSwimlane(swimlane.id);
        swimlane = getSwimlaneById(this.blackboard, swimlane.id);
      }
      if (!swimlane) {
        const created = await this.createWhatsAppDefaultSwimlane(`flitterbot: ${userId}`, userId);
        this.log(`created WhatsApp default swimlane for user "${userId}" (${created.id})`);
        continue;
      }
      if (!this.swimlaneManager.get(swimlane.id)) this.swimlaneManager.rehydrateSwimlane(swimlane);
    }
  }

  private async createWhatsAppDefaultSwimlane(
    swimlaneName: string,
    userId: string,
  ): Promise<{ id: string; name: string }> {
    const spawn = await this.createSwimlaneWithSession({
      name: swimlaneName,
      cwd: this.config.projectsDir,
      type: "default",
      userId,
    });
    if (!spawn.ok) throw spawn.spawnError;
    this.enqueueDefaultSwimlaneFirstMessage(spawn.managed);
    return { id: spawn.id, name: spawn.name };
  }

  private enqueueDefaultSwimlaneFirstMessage(managed: ManagedSwimlane): void {
    const text = this.config.defaultAgentFirstMessage.trim();
    if (!text || !managed.swimlaneId) return;
    managed.queue.enqueue({
      id: `default-swimlane-init-${managed.swimlaneId}`,
      text,
      source: "init",
      sender: "system",
      metadata: {
        swimlane_id: managed.swimlaneId,
        swimlane_name: managed.swimlaneName ?? undefined,
        via: "default-swimlane",
      },
      receivedAt: new Date().toISOString(),
    });
  }

  private createSwimlaneTools(swimlaneId: string): FlitterbotTool[] {
    const swimlane = getSwimlaneById(this.blackboard, swimlaneId);
    return this.createCustomTools(swimlane?.type ?? "orchestrator", swimlaneId);
  }

  private persistSwimlaneWhatsAppOwner(
    swimlaneId: string,
    swimlaneName: string,
    remoteJid: string,
    content = "WhatsApp swimlane owner set.",
  ): void {
    try {
      persistInboundMessage(this.blackboard, {
        source: "agent",
        content,
        sender: "system",
        swimlaneId,
        metadata: {
          swimlane_id: swimlaneId,
          swimlane_name: swimlaneName,
          remote_jid: remoteJid,
        },
      });
    } catch (error) {
      this.log(
        `swimlane WhatsApp owner persist failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  createCustomTools(type: SwimlaneType = "default", swimlaneId?: string): FlitterbotTool[] {
    const tools: FlitterbotTool[] = [createQueryBlackboardTool(this.blackboard)];

    if (type === "default") {
      tools.push({
        name: "prep_launch",
        label: "Prepare Swimlane Launches",
        description:
          "Return editable swimlane launch cards without creating swimlanes. Use this instead of create_swimlane when the user asks to 'prepare', 'stage', 'review', 'batch launch', 'create many', 'tackle all', or other words implying multiple simultaneoous swimlane creation, rollout or task implementations. This is the default tool to use in case of batch swimlane or task fan out",
        parameters: {
          type: "object",
          properties: {
            launches: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  cwd: {
                    type: "string",
                    description:
                      "Absolute working directory prefixed with @, for example @/Users/name/project.",
                  },
                  message: { type: "string" },
                },
                required: ["name", "cwd", "message"],
                additionalProperties: false,
              },
            },
          },
          required: ["launches"],
          additionalProperties: false,
        },
        execute: async (_toolCallId: string, params: Record<string, unknown>) => {
          const launches = params.launches as unknown[];
          return {
            content: [
              {
                type: "text",
                text: `${launches.length} swimlane launch${launches.length === 1 ? "" : "es"} prepared.`,
              },
            ],
            details: undefined,
          };
        },
      });

      tools.push({
        name: "create_swimlane",
        label: "Create Swimlane",
        description:
          "Create a new swimlane and spawn a dedicated orchestrator for it. Use when the user requests any work (features, bugs, investigations, even web research) that might benefit from a dedicated session.",
        parameters: {
          type: "object",
          properties: {
            suggested_name: {
              type: "string",
              description:
                "Your suggested name for the swimlane — 2-4 words, lowercase, dash-separated. Prefix it with intent: 'i-' for investigations, 'wr-' for web research, 'bug-' or 'fix-' for bug fixes, 'bs-' for repo brainstorms (e.g. 'i-wu-lifecycle', 'fix-auth-token-refresh'). The tool normalizes this into a canonical name by stripping the leading intent prefix, so the stored swimlane name, worktree dir, and branch stay tight. The canonical name is returned in the response — use it for any subsequent references.",
            },
            message: {
              type: "string",
              description:
                "Optional agent-authored context appended after the passed-through user message. Use for interpretation, constraints, repo/spec paths, or batch-created swimlane instructions. Do not duplicate the user's request here during normal single-swimlane creation — the runtime passes the user's message through automatically.",
            },
            cwd: {
              type: "string",
              description:
                "Absolute path to use as the working directory for the new swimlane's orchestrator and agents.",
            },
            skipUserMessage: {
              type: "boolean",
              description:
                "Set true only when batch-creating multiple new swimlanes and the message field contains the targeted full prompt for this swimlane. Leave false/omitted for normal swimlane creation so the runtime can pass through the relevant user messages.",
            },
          },
          required: ["suggested_name", "cwd"],
          additionalProperties: false,
        },
        execute: async (_toolCallId: string, params: Record<string, unknown>) => {
          const {
            suggested_name: suggestedName,
            message: agentMessage,
            cwd: cwdParam,
            skipUserMessage: skipUserMessageParam,
          } = params as {
            suggested_name: string;
            message?: string;
            cwd: string;
            skipUserMessage?: boolean;
          };
          const name = stripSwimlaneNamePrefix(suggestedName);
          const skipUserMessage = skipUserMessageParam === true;
          if (skipUserMessage && !agentMessage?.trim()) {
            return {
              content: [
                {
                  type: "text",
                  text: "Error: skipUserMessage=true is only valid when message contains the targeted batch prompt for this swimlane.",
                },
              ],
              details: { error: true },
            };
          }

          if (!fs.existsSync(cwdParam)) {
            return {
              content: [
                {
                  type: "text",
                  text: `Error: cwd path "${cwdParam}" does not exist`,
                },
              ],
              details: {},
            };
          }
          const effectiveCwd = cwdParam;
          const parentSwimlane = swimlaneId ? getSwimlaneById(this.blackboard, swimlaneId) : null;
          const sourceSession = swimlaneId
            ? this.swimlaneManager.get(swimlaneId)
            : this.swimlaneManager.getDefault();
          const currentItem = sourceSession?.queue.getCurrentItem();
          const currentUserText = currentItem?.text
            ? stripInjectedDatetimeBlocks(currentItem.text)
            : undefined;
          const inheritedReplyMetadata = whatsappReplyMetadataFrom(currentItem);
          const contextBoundary = getLatestSwimlaneCreatedAt(
            this.blackboard,
            parentSwimlane?.user_id ?? undefined,
          );
          const messagesAtInvocation =
            type === "default" && sourceSession && currentUserText && !skipUserMessage
              ? getRecentDefaultMessages(
                  this.blackboard,
                  sourceSession.swimlaneId,
                  10,
                  contextBoundary,
                )
              : [];

          const nameTrace =
            suggestedName !== name ? `"${name}" (from "${suggestedName}")` : `"${name}"`;
          this.log(`default agent creating swimlane ${nameTrace} cwd=${effectiveCwd}`);

          const userId =
            parentSwimlane?.user_id ?? (await loadWhatsAppConfig()).defaultUser ?? undefined;

          const spawn = await this.createSwimlaneWithSession({
            name,
            cwd: effectiveCwd,
            userId,
          });

          if (!spawn.ok) {
            return {
              content: [
                {
                  type: "text",
                  text: `Swimlane creation failed before orchestrator spawn: ${spawn.spawnError.message}`,
                },
              ],
              details: {
                swimlaneId: spawn.id,
                canonicalName: spawn.name,
                suggestedName,
                namePrefixStripped: suggestedName !== name,
                error: true,
              },
            };
          }

          const ws = { id: spawn.id, name: spawn.name };
          const orchestrator = spawn.managed;

          try {
            const inheritedRemoteJid = extractRemoteJid(inheritedReplyMetadata);
            if (inheritedRemoteJid) {
              orchestrator.whatsappRemoteJid = inheritedRemoteJid;
              this.persistSwimlaneWhatsAppOwner(ws.id, ws.name, inheritedRemoteJid);
            }
            const tmuxBootstrapMessage = resolveTmuxBootstrapMessage(
              this.config.tmuxEnabled,
              this.config.tmuxBootstrapMessage,
            );

            if (currentUserText && !skipUserMessage) {
              let prompt: string;
              try {
                if (messagesAtInvocation.length > 1) {
                  const relevance = await classifyContextRelevance(
                    messagesAtInvocation,
                    ws.name,
                    await this.resolveModelRuntime(),
                    this.config,
                    agentMessage,
                    this.log.bind(this),
                  );
                  const relevantTexts = messagesAtInvocation
                    .filter((_, index) => relevance[index])
                    .map((message) => message.content);

                  if (relevantTexts.length > 1) {
                    if (!relevantTexts.includes(currentUserText)) {
                      relevantTexts.push(currentUserText);
                    }
                    prompt = formatSwimlanePrompt(
                      relevantTexts,
                      ws.name,
                      ws.id,
                      agentMessage,
                      tmuxBootstrapMessage,
                    );
                    this.log(
                      `context classifier: ${relevantTexts.length}/${messagesAtInvocation.length} messages relevant for "${ws.name}"`,
                    );
                  } else {
                    prompt = this.swimlaneManager.buildSwimlanePrompt(
                      currentUserText,
                      ws.name,
                      ws.id,
                      agentMessage,
                      tmuxBootstrapMessage,
                    );
                  }
                } else {
                  prompt = this.swimlaneManager.buildSwimlanePrompt(
                    currentUserText,
                    ws.name,
                    ws.id,
                    agentMessage,
                    tmuxBootstrapMessage,
                  );
                }
              } catch (error) {
                this.log(
                  `context classifier failed, falling back to single message: ${error instanceof Error ? error.message : String(error)}`,
                );
                this.wsHub.broadcast({
                  type: "error",
                  message:
                    "Context classification failed — swimlane context limited to current message.",
                });
                prompt = this.swimlaneManager.buildSwimlanePrompt(
                  currentUserText,
                  ws.name,
                  ws.id,
                  agentMessage,
                  tmuxBootstrapMessage,
                );
              }

              orchestrator.queue.enqueue({
                id: `ws-init-${ws.id}`,
                text: prompt,
                source: "web",
                sender: "system",
                metadata: {
                  swimlane_id: ws.id,
                  swimlane_name: ws.name,
                  ...inheritedReplyMetadata,
                },
                receivedAt: new Date().toISOString(),
              });
              this.log(`enqueued original user message onto swimlane "${ws.name}" (${ws.id})`);
            } else if (skipUserMessage && agentMessage) {
              const prompt = formatSwimlanePrompt(
                [],
                ws.name,
                ws.id,
                agentMessage,
                tmuxBootstrapMessage,
              );
              orchestrator.queue.enqueue({
                id: `ws-init-${ws.id}`,
                text: prompt,
                source: "web",
                sender: "system",
                metadata: {
                  swimlane_id: ws.id,
                  swimlane_name: ws.name,
                  ...inheritedReplyMetadata,
                },
                receivedAt: new Date().toISOString(),
              });
              this.log(
                `enqueued agent-only message onto swimlane "${ws.name}" (${ws.id}) [batch mode]`,
              );
            }

            const passthroughNote = skipUserMessage
              ? agentMessage
                ? " with agent-authored context (batch mode)"
                : ""
              : currentUserText
                ? " and user message passed through"
                : "";
            const normalizationNote =
              suggestedName !== name
                ? ` Suggested name "${suggestedName}" normalized to canonical "${name}".`
                : "";
            return {
              content: [
                {
                  type: "text",
                  text: `Swimlane created (ID: ${ws.id}, canonical name: "${ws.name}"). Orchestrator spawned${passthroughNote}.${normalizationNote} Use the canonical name for any subsequent references.`,
                },
              ],
              details: {
                swimlaneId: ws.id,
                canonicalName: ws.name,
                suggestedName,
                namePrefixStripped: suggestedName !== name,
              },
            };
          } catch (error) {
            return {
              content: [
                {
                  type: "text",
                  text: `Swimlane "${ws.name}" (ID: ${ws.id}) created and orchestrator spawned, but bootstrap prompt enqueue failed: ${error instanceof Error ? error.message : String(error)}`,
                },
              ],
              details: {
                swimlaneId: ws.id,
                canonicalName: ws.name,
                suggestedName,
                namePrefixStripped: suggestedName !== name,
                error: true,
              },
            };
          }
        },
      });

      tools.push({
        name: "enqueue_message",
        label: "Enqueue Message",
        description:
          "Send a follow-up or clarification to an existing swimlane when the user amends instructions for a recently created swimlane, clarifies an existing ask, or explicitly requests communication with that swimlane. Ask the user to identify the target if needed. Create a new swimlane for each new ask, even in the same repository, unless it clearly amends the prior ask. Treat additional requirements even if on related topic in the same repo as new work by default, for which you can create_swimlane for parallel implementation.",
        parameters: {
          type: "object",
          properties: {
            swimlane_id: {
              type: "string",
              description: "ID of the target swimlane",
            },
            message: {
              type: "string",
              description:
                "Message content to deliver to the orchestrator. Include relevant context.",
            },
          },
          required: ["swimlane_id", "message"],
          additionalProperties: false,
        },
        execute: async (_toolCallId: string, params: Record<string, unknown>) => {
          const { swimlane_id, message } = params as { swimlane_id: string; message: string };
          const ws = getSwimlaneById(this.blackboard, swimlane_id);
          if (!ws) {
            return {
              content: [{ type: "text", text: `Swimlane not found: ${swimlane_id}` }],
              details: { error: true },
            };
          }
          if (ws.status === "closed") {
            return {
              content: [{ type: "text", text: `Swimlane is closed: ${ws.name}` }],
              details: { error: true },
            };
          }

          const orchestrator = this.swimlaneManager.get(ws.id);
          if (!orchestrator) {
            return {
              content: [
                {
                  type: "text",
                  text: `No running orchestrator for swimlane: ${ws.name}`,
                },
              ],
              details: { error: true },
            };
          }

          try {
            orchestrator.queue.assertAccepting();
            const persisted = persistInboundMessage(this.blackboard, {
              source: "agent",
              content: message,
              sender: "system",
              swimlaneId: orchestrator.swimlaneId,
              metadata: {
                swimlane_id: ws.id,
                swimlane_name: ws.name,
                enqueued_by: "enqueue_message_tool",
              },
            });
            orchestrator.queue.enqueue({
              id: `enq-msg-${crypto.randomUUID()}`,
              text: message,
              source: "agent",
              sender: "system",
              metadata: {
                swimlane_id: ws.id,
                swimlane_name: ws.name,
              },
              receivedAt: new Date().toISOString(),
              serverMessageId: persisted.id,
            });
          } catch (enqueueError) {
            return {
              content: [
                {
                  type: "text",
                  text: `Failed to enqueue message to swimlane "${ws.name}": ${enqueueError instanceof Error ? enqueueError.message : String(enqueueError)}`,
                },
              ],
              details: { error: true },
            };
          }

          this.log(
            `enqueued message onto swimlane "${ws.name}" (${ws.id}), queue depth: ${orchestrator.queue.getDepth()}`,
          );

          return {
            content: [
              {
                type: "text",
                text: `Message enqueued to swimlane "${ws.name}" (queue depth: ${orchestrator.queue.getDepth()}).`,
              },
            ],
            details: {
              swimlaneId: ws.id,
              swimlaneName: ws.name,
              queueDepth: orchestrator.queue.getDepth(),
            },
          };
        },
      });
    }

    if (type === "orchestrator") {
      tools.push({
        name: "set_up_worktree",
        label: "Set Up Worktree",
        description:
          "Inspect or apply the current swimlane's git worktree setup. mode is required. mode:'inspect' accepts no other args and reports the current repo, swimlane worktree, [flitterbot] config, resolved create base, planned create path, and discovery advisory when config is missing. mode:'apply' creates a new worktree when path is omitted, or attaches an existing worktree when path is provided. Applying requires [flitterbot] bootstrap config; if config is missing, no worktree is created and the agent should run inspect. base_ref chooses the create base, or updates only the recorded merge target when the swimlane already has a worktree; it never rebases/resets/moves the checkout. Attaching with path requires base_ref so the merge target is explicit. force:true means delink the current swimlane worktree association and mint a fresh new worktree; force cannot be combined with path. Swimlane and repo are ambient: the tool is bound to the current swimlane, and repo is resolved from the orchestrator cwd then anchored on the repo's main worktree.",

        parameters: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: ["inspect", "apply"],
              description:
                "Required. inspect reports config/discovery and makes no changes; apply creates, attaches, or retargets the swimlane worktree.",
            },
            path: {
              type: "string",
              description:
                "Existing git worktree path to attach. Only valid with mode:'apply', and base_ref is required with path.",
            },
            base_ref: {
              type: "string",
              description:
                "Branch to fork from for create, or recorded merge target for an existing/attached worktree. Does NOT accept SHAs or tags.",
            },
            force: {
              type: "boolean",
              description:
                "Only valid with mode:'apply' and no path. Delink the current swimlane worktree association and mint a fresh new worktree; old worktree is left on disk.",
            },
          },
          required: ["mode"],
          additionalProperties: false,
        },
        execute: async (_toolCallId: string, params: Record<string, unknown>) => {
          const { mode, path, base_ref, force } = params as {
            mode: "inspect" | "apply";
            path?: string;
            base_ref?: string;
            force?: boolean;
          };
          if (!swimlaneId) {
            return {
              content: [
                { type: "text", text: "Error: set_up_worktree is only available on a swimlane." },
              ],
              details: { ok: false },
            };
          }
          const swimlane_id = swimlaneId;
          const swimlane = getSwimlaneById(this.blackboard, swimlane_id);
          const orchestratorCwd =
            swimlane?.type === "orchestrator" && swimlane.status !== "closed"
              ? swimlane.cwd
              : undefined;
          if (!orchestratorCwd) {
            return {
              content: [
                {
                  type: "text",
                  text: `Error: no open orchestrator swimlane found for ${swimlane_id} — cannot resolve repository defaults.`,
                },
              ],
              details: { ok: false, swimlaneId: swimlane_id },
            };
          }
          const result = await executeSetUpWorktree(
            this.blackboard,
            swimlane_id,
            orchestratorCwd,
            mode,
            base_ref,
            force,
            path,
          );
          if (result.ok) {
            const worktreePiSessionId = this.swimlaneManager.get(swimlane_id)?.swimlaneId;
            if (worktreePiSessionId) {
              this.swimlaneManager.toolDisplayCache.invalidateSwimlane(worktreePiSessionId);
              this.wsHub.broadcast({ type: "worktree_changed", swimlaneId: swimlane_id });
            }
          }
          return { content: [{ type: "text", text: result.message }], details: result };
        },
      });

      const closeSwimlaneId = swimlaneId;
      tools.push({
        name: "close_swimlane",
        label: "Close Swimlane",
        description:
          'Close the current swimlane. ONLY call when the user explicitly signals finality (e.g., "looks good", "ship it", "done"). Requests like "merge with main" or "rebase" are NOT close signals — run those as git commands directly. Mode is required: "merge" merges the branch and closes the swimlane; "noop" skips all git operations and just closes the swimlane record (use only when the user explicitly says don\'t merge). commit_message is required: it is used to commit any uncommitted in-flight work in the worktree before the merge — author it from `git log <base>..HEAD --oneline` and `git diff HEAD` so it describes the actual work, not a placeholder. The merge commit itself uses git\'s default message ("Merge branch \'X\' into Y"). Merge uses a two-call flow: call first with base_branch omitted to get a non-destructive preview (returns current branch + resolved base branch); relay to user as "Merge <current> → <base>. Confirm, or name a different branch." If resolved base is null, ask the user for a branch first. Call again with explicit base_branch to execute. On merge conflicts the tool aborts cleanly, leaves the repo untouched, returns the conflict list, and the swimlane stays open; resolve each file intelligently (retain both sides when additive/non-overlapping, pick the superseding side when one replaces the other, stop and ask the user if ambiguous — never silently discard), then call close_swimlane again. Don\'t autonomously open PRs. Don\'t autonomously merge into main unless the user named it.',
        parameters: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: ["merge", "noop"],
              description:
                '"merge" commits uncommitted changes, merges branch to the swimlane\'s base branch, and pushes. On the first merge call with base_branch omitted, returns a non-destructive preview with the current branch and resolved base branch for user confirmation; pass explicit base_branch on the follow-up call to actually execute. "noop" skips all git operations — just closes the swimlane and ends the session.',
            },
            commit_message: {
              type: "string",
              description:
                'Commit message used when auto-committing any uncommitted in-flight work in the worktree before the merge. Required. Must describe the actual work in this swimlane — do NOT use placeholder/chore filler. Ignored for noop mode and on preview calls, but still required (write a short reason like "closing: <why>").',
            },
            base_branch: {
              type: "string",
              pattern: "\\S",
              description:
                "Target branch to merge into. Omit this field on the first call to preview the swimlane's recorded base branch. Pass an explicit nonblank branch name on the confirming call to execute; this overrides the recorded base branch and skips the preview. Do not pass an empty string. Ignored in noop mode.",
            },
          },
          required: ["mode", "commit_message"],
          additionalProperties: false,
        },
        execute: async (_toolCallId: string, params: Record<string, unknown>) => {
          const { mode, commit_message, base_branch } = params as {
            mode: "merge" | "noop";
            commit_message: string;
            base_branch?: string;
          };
          if (!closeSwimlaneId) {
            return {
              content: [{ type: "text", text: "Error: close_swimlane is not bound to a swimlane" }],
              details: { ok: false },
            };
          }
          const managed = this.swimlaneManager.get(closeSwimlaneId);
          if (!managed) {
            return {
              content: [{ type: "text", text: "Error: Orchestrator session not found" }],
              details: {},
            };
          }
          if (managed.closeRequested) {
            return {
              content: [{ type: "text", text: "Swimlane close is already in progress" }],
              details: { ok: false, swimlaneId: closeSwimlaneId },
            };
          }
          managed.queue.freezeAdmission();
          try {
            const result = await executeCloseSwimlane(
              this.blackboard,
              closeSwimlaneId,
              mode,
              commit_message,
              base_branch,
            );
            if (result.ok) {
              this.swimlaneManager.requestSwimlaneClose(closeSwimlaneId, "tool");
            } else {
              managed.queue.restoreAdmission();
            }
            return { content: [{ type: "text", text: result.message }], details: result };
          } catch (error) {
            managed.queue.restoreAdmission();
            throw error;
          }
        },
      });
    }

    return tools;
  }

  private async sendWhatsAppCommand(command: DaemonCommand): Promise<DaemonResponse> {
    if (!this.whatsappEnabled) return { ok: false, status: "disabled" };
    try {
      const response = await sendDaemonCommand(command);
      if (response.daemon) {
        this.whatsappStatusCache = this.mapDaemonStatus(response.daemon);
      }
      return response;
    } catch {
      await this.startWhatsAppDaemon();
      const response = await sendDaemonCommand(command);
      if (response.daemon) {
        this.whatsappStatusCache = this.mapDaemonStatus(response.daemon);
      }
      return response;
    }
  }

  private getWhatsAppStatusSnapshot(): {
    status: ControlSurfaceWhatsAppStatus;
    pid?: number;
    managedByControlSurface: true;
    requiresManualAuth?: boolean;
  } {
    return this.whatsappStatusCache;
  }

  private mapDaemonStatus(daemon?: {
    status: ControlSurfaceWhatsAppStatus;
    pid?: number;
    requiresManualAuth?: boolean;
  }): {
    status: ControlSurfaceWhatsAppStatus;
    pid?: number;
    managedByControlSurface: true;
    requiresManualAuth?: boolean;
  } {
    if (!daemon) {
      return { status: "stopped", managedByControlSurface: true };
    }

    return {
      status: daemon.status,
      pid: daemon.pid,
      managedByControlSurface: true,
      requiresManualAuth: daemon.requiresManualAuth,
    };
  }

  private async refreshWhatsAppStatus(): Promise<void> {
    if (!this.whatsappEnabled) return;
    const prev = this.whatsappStatusCache.status;
    this.whatsappStatusCache = this.mapDaemonStatus(await getDaemonStatus());
    if (this.whatsappStatusCache.status !== prev) {
      this.broadcastStatusChanged("whatsapp");
    }
  }

  private watchWhatsAppStatusSignal(): void {
    this.unwatchWhatsAppStatusSignal();
    const signalPath = getWhatsAppStatusSignalPath();
    const dir = path.dirname(signalPath);
    const basename = path.basename(signalPath);
    try {
      this.whatsappStatusWatcher = fs.watch(dir, (_, filename) => {
        if (filename !== basename) return;
        void this.refreshWhatsAppStatus();
      });
      this.whatsappStatusWatcher.on("error", () => {
        this.unwatchWhatsAppStatusSignal();
      });
    } catch {}
  }

  private unwatchWhatsAppStatusSignal(): void {
    if (this.whatsappStatusWatcher) {
      this.whatsappStatusWatcher.close();
      this.whatsappStatusWatcher = undefined;
    }
  }

  private broadcastStatusChanged(subsystem: string): void {
    this.wsHub.broadcast({
      type: "status_changed",
      subsystem,
      timestamp: new Date().toISOString(),
    });
  }

  private async ensureWhatsAppDaemon(): Promise<void> {
    if (!this.whatsappEnabled) {
      this.log("whatsapp daemon disabled via WHATSAPP_ENABLED");
      return;
    }
    await this.refreshWhatsAppStatus();
    if (this.whatsappStatusCache.status !== "stopped") return;
    try {
      await this.startWhatsAppDaemon();
    } catch (error) {
      this.log(`whatsapp start skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private startMaintenanceLoop(): void {
    this.maintenanceTimer = setInterval(async () => {
      try {
        await this.refreshConfig();
        pingBlackboard(this.blackboard);
        await this.refreshWhatsAppStatus();
        markStaleSessions(
          this.blackboard,
          this.config.stallMinutes,
          this.config.toolTimeoutMinutes,
        );
        const idleBefore = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const oldSessions = findIdleCleanupCandidates(this.blackboard, idleBefore);
        for (const session of oldSessions) {
          if (session.tmuxSession) {
            try {
              await killTmuxSession(session.tmuxSession);
            } catch {}
          }
          markSessionEnded(this.blackboard, session.sessionId, "idle_timeout");
        }
        for (const managed of this.swimlaneManager.list()) {
          const snapshot = managed.state.getSnapshot();
          if (snapshot.busy && snapshot.currentTurnStartedAt) {
            const age = Date.now() - Date.parse(snapshot.currentTurnStartedAt);
            if (age > this.config.toolTimeoutMinutes * 60_000) {
              const label = `${managed.type} swimlane=${managed.swimlaneId}`;
              const ageSeconds = Math.round(age / 1000);
              this.log(`queue turn appears stuck for ${ageSeconds}s (${label})`);
              setHealthFlag(
                this.blackboard,
                "stuck_turn",
                `Turn stuck for ${ageSeconds}s (${label})`,
                30,
              );
              const targetUserId =
                getSwimlaneById(this.blackboard, managed.swimlaneId)?.user_id ??
                metadataString(snapshot.currentItem?.metadata, "whatsapp_user_id");
              const remoteJid = extractRemoteJid(snapshot.currentItem?.metadata);
              if (!targetUserId && !remoteJid) {
                this.log(`stuck-turn WhatsApp alert skipped: no WhatsApp reply target (${label})`);
                continue;
              }
              this.sendWhatsAppCommand({
                command: "send",
                text: `⚠️ Stuck turn detected: ${label} — stuck for ${Math.round(age / 60_000)}min. Cron paused via circuit breaker (30min TTL).`,
                contextRef: undefined,
                ...(targetUserId ? { targetUserId } : { remoteJid }),
              }).catch((err) => {
                this.log(
                  `stuck-turn WhatsApp alert failed: ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            }
          }
        }
      } catch (error) {
        this.log(`maintenance error: ${error instanceof Error ? error.message : String(error)}`);
      }
    }, 60_000);
  }

  private ensurePidFile(): void {
    const existingPid = readPid(this.config.controlSurfacePidPath);
    if (existingPid && isPidRunning(existingPid)) {
      throw new Error(`control surface already running with pid ${existingPid}`);
    }
    fs.mkdirSync(path.dirname(this.config.controlSurfacePidPath), { recursive: true });
    fs.writeFileSync(this.config.controlSurfacePidPath, `${process.pid}\n`, "utf8");
  }

  log(message: string): void {
    const line = `[${new Date().toISOString()}] ${message}`;
    try {
      fs.appendFileSync(this.config.controlSurfaceLogPath, `${line}\n`, "utf8");
    } catch (error) {
      console.error("Control surface log write failed", error);
    }
  }

  private async handleWebSocketMessage(
    client: WebSocketClient,
    data: ControlSurfaceWebSocketClientEvent | unknown,
  ): Promise<void> {
    if (!data || typeof data !== "object") {
      console.warn("[ws] Dropping non-object WebSocket message (type=%s)", typeof data);
      return;
    }
    await this.refreshConfig();
    const payload = data as ControlSurfaceWebSocketClientEvent;
    if (payload.type === "ping") {
      this.wsHub.send(client.id, { type: "pong" });
      return;
    }
    if (payload.type === "subscribe" && typeof payload.swimlaneId === "string") {
      this.wsHub.subscribeClient(
        client.id,
        payload.swimlaneId,
        Array.isArray(payload.eventTypes) ? payload.eventTypes : undefined,
        payload.after,
      );
      return;
    }
    if (payload.type === "unsubscribe" && typeof payload.swimlaneId === "string") {
      this.wsHub.unsubscribeClient(client.id, payload.swimlaneId);
      return;
    }
    if (payload.type === "message" && typeof payload.text === "string") {
      const targetSwimlaneId =
        typeof payload.targetSwimlaneId === "string" ? payload.targetSwimlaneId : undefined;

      const clientMessageId =
        typeof payload.clientMessageId === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          payload.clientMessageId,
        )
          ? payload.clientMessageId
          : undefined;
      const serverMessageId = clientMessageId ?? crypto.randomUUID();
      let routerMeta: SwimlaneRoutingMeta = {};
      if (targetSwimlaneId) {
        const targetSession = this.swimlaneManager.get(targetSwimlaneId);
        if (targetSession?.swimlaneId) {
          routerMeta.swimlane_id = targetSession.swimlaneId;
          routerMeta.swimlane_name = targetSession.swimlaneName ?? undefined;
        }
      } else {
        try {
          const { classifyMessage } = await import("./classifier/classify.ts");
          const defaultSwimlaneId = this.swimlaneManager.getDefault()?.swimlaneId;
          const result = await classifyMessage(
            payload.text,
            this.blackboard,
            await this.resolveModelRuntime(),
            this.config,
            defaultSwimlaneId,
            (await loadWhatsAppConfig()).defaultUser ?? undefined,
          );
          routerMeta = { router_action: result.action };
          if (result.swimlane) {
            routerMeta.swimlane_id = result.swimlane.id;
            routerMeta.swimlane_name = result.swimlane.name;
          }
        } catch (error) {
          this.log(
            `router classification failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      try {
        this.enqueue({
          text: payload.text,
          source: "web",
          metadata: { via: "ws", ...routerMeta },
          targetSwimlaneId,
          webClientId: serverMessageId,
          images: Array.isArray(payload.images) ? payload.images : undefined,
          serverMessageId,
        });

        const MAX_USER_WA_LENGTH = 30_000;
        try {
          const wsLabel = routerMeta.swimlane_name ? `*[${routerMeta.swimlane_name}]* ` : "";
          const userText =
            payload.text.length > MAX_USER_WA_LENGTH
              ? `${payload.text.slice(0, MAX_USER_WA_LENGTH)}\n\n[...truncated — full message in web client]`
              : payload.text;
          await this.sendWhatsAppCommand({
            command: "send",
            text: `${wsLabel}*User (web):*\n---\n${userText}`,
            contextRef: undefined,
          });
        } catch (error) {
          this.log(
            `mirror web message to WhatsApp failed (len=${payload.text.length}): ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        this.log(`WS message enqueue failed for client ${client.id}: ${reason}`);
        this.wsHub.send(client.id, {
          type: "error",
          message: `Failed to deliver message — ${reason}`,
        });
      }
    }
  }
}

function takePendingAssistantMessage(managed: ManagedSwimlane) {
  const message = managed.pendingAssistantMessage;
  managed.pendingAssistantMessage = undefined;
  return message;
}

function formatHookMessage(eventName: string, payload: Record<string, unknown>): string {
  const sessionId = pickString(payload, ["session_id", "sessionId"]);
  const cwd = pickString(payload, ["cwd"]);
  const transcript = pickString(payload, ["transcript_path", "transcriptPath"]);
  const tmuxSession = pickString(payload, [
    "tmux_session",
    "tmuxSession",
    "FLITTERBOT_TMUX_SESSION",
  ]);
  const project = pickString(payload, ["project", "project_label", "projectLabel"]);
  const reason = pickString(payload, ["reason", "stop_reason", "session_end_reason"]);
  const agentManaged =
    payload.agent_managed === true ||
    payload.agentManaged === true ||
    payload.agent_managed === 1 ||
    payload.agentManaged === 1;
  const lastAssistantText = pickString(payload, [
    "lastAssistantText",
    "last_assistant_message",
    "lastAssistantMessage",
  ]);
  const lines = [
    `${humanizeHookEvent(eventName)}: ${hookVerb(eventName, pickString(payload, ["harness"]))}`,
    sessionId ? `Session ID: ${sessionId}` : undefined,
    project ? `Project: ${project}` : undefined,
    cwd ? `CWD: ${cwd}` : undefined,
    transcript ? `Transcript: ${transcript}` : undefined,
    eventName === "session-start" ? `Agent managed: ${agentManaged ? "yes" : "no"}` : undefined,
    tmuxSession ? `Tmux session: ${tmuxSession}` : undefined,
    reason ? `Reason: ${reason}` : undefined,
    lastAssistantText ? `Last output: "${lastAssistantText}"` : undefined,
  ].filter(Boolean);
  return lines.join("\n");
}

function metadataString(metadata: MessageMetadata | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function extractRemoteJid(metadata?: MessageMetadata): string | undefined {
  return metadataString(metadata, "remote_jid");
}

function whatsappReplyMetadataFrom(item?: QueueItem): MessageMetadata {
  const remoteJid = extractRemoteJid(item?.metadata);
  const contextRef = metadataString(item?.metadata, "context_ref");
  return {
    ...(remoteJid ? { remote_jid: remoteJid } : {}),
    ...(contextRef ? { context_ref: contextRef } : {}),
  };
}

function pickString(payload: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

function humanizeHookEvent(eventName: string): string {
  return eventName
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

function hookVerb(eventName: string, harness?: string): string {
  const agentName = harness === "codex" ? "Codex" : "Claude Code";
  switch (eventName) {
    case "session-start":
      return `${agentName} session started.`;
    case "stop":
      return `${agentName} session stopped.`;
    case "session-end":
      return `${agentName} session ended.`;
    case "subagent-start":
      return `${agentName} subagent started.`;
    case "subagent-stop":
      return `${agentName} subagent stopped.`;
    default:
      return "Hook event received.";
  }
}

function readPid(pidPath: string): number | undefined {
  try {
    if (!fs.existsSync(pidPath)) return undefined;
    const value = Number(fs.readFileSync(pidPath, "utf8").trim());
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isPidRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
