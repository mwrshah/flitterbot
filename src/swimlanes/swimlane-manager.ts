import fs from "node:fs";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";
import type { BlackboardDatabase } from "../blackboard/db.ts";
import {
  closeSwimlaneRows,
  getSwimlaneById,
  getSwimlaneByName,
  insertSwimlane,
  nextSwimlaneName,
  reopenSwimlaneRows,
  replaceDefaultSwimlane,
  setSwimlaneCwd,
  setSwimlanePinned,
  setSwimlaneStatus,
  touchSwimlaneEvent,
  upsertSwimlaneRuntime,
} from "../blackboard/swimlanes.ts";
import { type FlitterbotConfig, isThinkingLevel } from "../config/schema.ts";
import type {
  ApiError,
  MessageMetadata,
  SwimlaneRow,
  SwimlaneType,
} from "../contracts/blackboard.ts";
import type { ChatTimelineMessage } from "../contracts/timeline.ts";
import { InterruptRetryGuard } from "../interrupt-retry-guard.ts";
import type { WebSocketHub } from "../ws/hub.ts";
import { createFlitterbotAgent } from "./create-agent.ts";
import type { FlitterbotTool } from "./flitterbot-extension.ts";
import { formatSwimlanePrompt } from "./format-swimlane-prompt.ts";
import { subscribeToPiSession } from "./pi-subscribe.ts";
import {
  type ForkSource,
  openPiSession,
  prepareNewPiSession,
  readPiSessionHeaderId,
} from "./session-file.ts";
import {
  reconcileAllSwimlaneSessionFiles,
  reconcileSessionFile,
  reconcileSwimlaneSessionFile,
  requireSessionFile,
} from "./session-file-placement.ts";
import { SwimlaneState } from "./swimlane-state.ts";
import { terminateDownstreamSessions } from "./terminate-downstream-sessions.ts";
import { createToolDisplayContextCache, type ToolDisplayContextCache } from "./tool-display.ts";
import { type QueueItem, TurnQueue } from "./turn-queue.ts";

export { formatSwimlanePrompt };

type CreateInput = {
  name: string;
  cwd: string;
  userId?: string | null;
  repoPath?: string | null;
  worktreePath?: string | null;
  baseBranch?: string | null;
  customTools?: FlitterbotTool[] | ((id: string) => FlitterbotTool[]);
  fork?: ForkSource;
};

type SwimlaneOperationContext = {
  swimlaneId: string;
};

type CloseRequest = {
  swimlaneId: string;
  requestedBy: "tool" | "api";
  finalizationStarted: boolean;
};

export interface ManagedSwimlane {
  runtime: AgentSessionRuntime | null;
  queue: TurnQueue;
  state: SwimlaneState;
  type: SwimlaneType;
  swimlaneId: string;
  swimlaneName: string;
  createdAt: string;
  modelInfo: {
    provider: string;
    id: string;
    entryId: string;
    thinkingLevel: ModelThinkingLevel;
  };
  unsubscribe: () => void;
  closeRequested?: CloseRequest;
  pendingModelRequest?: { id: string };
  pendingThinkingRequest?: { level: ModelThinkingLevel };
  pendingAssistantMessage?: ChatTimelineMessage;
  interruptRetryGuard: InterruptRetryGuard;
  whatsappRemoteJid?: string;
}

export type ProcessQueueItemCallback = (
  managed: ManagedSwimlane,
  item: QueueItem,
  steered?: boolean,
  onAccepted?: () => void,
) => Promise<void>;

function rewriteSessionHeaderCwd(sessionFile: string, cwd: string): string | undefined {
  const content = fs.readFileSync(sessionFile, "utf8");
  const lines = content.split("\n");
  const headerLine = lines[0];
  if (!headerLine?.trim()) throw new Error(`Session file has no header: ${sessionFile}`);
  const header = JSON.parse(headerLine) as Record<string, unknown>;
  if (header.type !== "session")
    throw new Error(`Session file header is not a session: ${sessionFile}`);
  const previousCwd = typeof header.cwd === "string" ? header.cwd : undefined;
  header.cwd = cwd;
  lines[0] = JSON.stringify(header);
  fs.writeFileSync(sessionFile, lines.join("\n"));
  return previousCwd;
}

export class SwimlaneManager {
  private primaryDefault?: ManagedSwimlane;
  private readonly swimlanes = new Map<string, ManagedSwimlane>();
  private readonly blackboard: BlackboardDatabase;
  private readonly configLoader: () => FlitterbotConfig;
  private readonly wsHub: WebSocketHub;
  private readonly runtimeInstanceId: string;
  private readonly startedAt: number;
  private readonly processCallback: ProcessQueueItemCallback;
  private readonly log: (message: string) => void;
  private readonly operationTails = new Map<string, Promise<void>>();
  readonly toolDisplayCache: ToolDisplayContextCache;

  constructor(
    blackboard: BlackboardDatabase,
    wsHub: WebSocketHub,
    runtimeInstanceId: string,
    startedAt: number,
    processCallback: ProcessQueueItemCallback,
    log: (message: string) => void,
    configLoader: () => FlitterbotConfig,
  ) {
    this.blackboard = blackboard;
    this.configLoader = configLoader;
    this.wsHub = wsHub;
    this.runtimeInstanceId = runtimeInstanceId;
    this.startedAt = startedAt;
    this.processCallback = processCallback;
    this.log = log;
    this.toolDisplayCache = createToolDisplayContextCache(blackboard);
  }

  private get config(): FlitterbotConfig {
    return this.configLoader();
  }

  getDefault(): ManagedSwimlane | undefined {
    return this.primaryDefault;
  }

  get(swimlaneId: string): ManagedSwimlane | undefined {
    return this.swimlanes.get(swimlaneId);
  }

  list(): ManagedSwimlane[] {
    return Array.from(this.swimlanes.values());
  }

  assertDownstreamSessionStartAdmission(swimlaneId: string): void {
    const row = getSwimlaneById(this.blackboard, swimlaneId);
    if (!row || row.status === "closed") throw new Error("swimlane is not open");
    const managed = this.swimlanes.get(swimlaneId);
    if (!managed) throw new Error("swimlane has no managed runtime");
    managed.queue.assertAccepting();
  }

  async withOperation<T>(
    context: SwimlaneOperationContext,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.operationTails.get(context.swimlaneId) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(operation);
    const tail = result.then(
      () => {},
      () => {},
    );
    this.operationTails.set(context.swimlaneId, tail);
    try {
      return await result;
    } finally {
      if (this.operationTails.get(context.swimlaneId) === tail) {
        this.operationTails.delete(context.swimlaneId);
      }
    }
  }

  interruptSwimlane(
    swimlaneId: string,
  ): { bashAborted: boolean; settlement: Promise<void> } | null {
    const managed = this.swimlanes.get(swimlaneId);
    if (!managed) return null;

    const session = managed.runtime?.session;
    if (!session) return { bashAborted: false, settlement: Promise.resolve() };

    managed.interruptRetryGuard.suppress(session);
    const settlement = session.abort().finally(() => managed.interruptRetryGuard.restore(session));
    let bashAborted = false;
    try {
      if (session.isBashRunning) {
        session.abortBash();
        bashAborted = true;
      }
    } catch {}
    return { bashAborted, settlement };
  }

  async withActiveOperation<T>(
    context: SwimlaneOperationContext,
    customTools: FlitterbotTool[],
    operation: (managed: ManagedSwimlane) => Promise<T> | T,
  ): Promise<T> {
    return this.withOperation(context, async () => {
      const managed = this.swimlanes.get(context.swimlaneId);
      if (!managed) throw new Error(`No managed swimlane ${context.swimlaneId}`);
      await this.activateSwimlaneOnce(managed, customTools);
      return operation(managed);
    });
  }

  async withIdleActiveOperation<T>(
    context: SwimlaneOperationContext,
    customTools: FlitterbotTool[],
    operation: (managed: ManagedSwimlane) => Promise<T> | T,
  ): Promise<T> {
    return this.withOperation(context, async () => {
      const managed = this.swimlanes.get(context.swimlaneId);
      if (!managed) throw new Error(`No managed swimlane ${context.swimlaneId}`);
      if (!managed.queue.pause()) throw new Error("Pi session is busy");
      try {
        await this.activateSwimlaneOnce(managed, customTools);
        return await operation(managed);
      } finally {
        managed.queue.resume();
      }
    });
  }

  requestSwimlaneClose(swimlaneId: string, requestedBy: CloseRequest["requestedBy"]): void {
    const managed = this.swimlanes.get(swimlaneId);
    if (!managed) throw new Error(`Swimlane is not managed: ${swimlaneId}`);
    const row = getSwimlaneById(this.blackboard, swimlaneId);
    if (!row || row.status === "closed") throw new Error(`Swimlane is not open: ${swimlaneId}`);
    managed.closeRequested = {
      swimlaneId,
      requestedBy,
      finalizationStarted: requestedBy === "api",
    };
  }

  async closeSwimlane<T>(context: SwimlaneOperationContext, prepare: () => Promise<T>): Promise<T> {
    const admission = this.swimlanes.get(context.swimlaneId)?.queue;
    admission?.freezeAdmission();
    try {
      return await this.withPausedSwimlaneOperation(context, async (managed) => {
        let result: T;
        try {
          result = await prepare();
        } catch (error) {
          managed?.queue.restoreAdmission();
          throw error;
        }
        if (managed) {
          this.requestSwimlaneClose(context.swimlaneId, "api");
        }
        try {
          await this.finalizeSwimlaneCloseWithinOperation(context.swimlaneId);
        } catch (error) {
          if (managed) {
            managed.closeRequested = undefined;
            managed.queue.restoreAdmission();
          }
          throw error;
        }
        return result;
      });
    } catch (error) {
      this.swimlanes.get(context.swimlaneId)?.queue.restoreAdmission();
      throw error;
    }
  }

  private async withPausedSwimlaneOperation<T>(
    context: SwimlaneOperationContext,
    operation: (managed: ManagedSwimlane | undefined) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      await this.swimlanes.get(context.swimlaneId)?.queue.waitForSettlement();
      const outcome = await this.withOperation(context, async () => {
        const managed = this.swimlanes.get(context.swimlaneId);
        if (managed && !managed.queue.pause() && !managed.queue.isStopped()) {
          return { retry: true as const };
        }
        try {
          return { retry: false as const, result: await operation(managed) };
        } catch (error) {
          managed?.queue.resume();
          throw error;
        }
      });
      if (!outcome.retry) return outcome.result;
    }
  }

  async finalizeSwimlaneClose(swimlaneId: string): Promise<void> {
    await this.withOperation({ swimlaneId }, () =>
      this.finalizeSwimlaneCloseWithinOperation(swimlaneId),
    );
  }

  async setPinned(
    context: SwimlaneOperationContext,
    pinned: boolean,
  ): Promise<{ ok: true; swimlaneId: string; pinned: boolean }> {
    return this.withOperation(context, async () => {
      const previous = getSwimlaneById(this.blackboard, context.swimlaneId);
      if (!previous) throw new Error(`Swimlane not found: ${context.swimlaneId}`);
      this.assertValidPersistedSession(previous);
      const previousPlacement =
        previous.status === "closed" && !previous.pinned ? "archived" : "active";
      const desiredPlacement = previous.status === "closed" && !pinned ? "archived" : "active";
      try {
        reconcileSessionFile(
          this.blackboard,
          context.swimlaneId,
          desiredPlacement,
          this.config.controlSurfaceSessionsDir,
          this.config.controlSurfaceArchivedSessionsDir,
        );
        const swimlane = setSwimlanePinned(this.blackboard, context.swimlaneId, pinned);
        this.wsHub.broadcast({
          type: "swimlanes_changed",
          reason: "pinned",
          swimlaneId: context.swimlaneId,
          swimlaneName: swimlane.name,
        });
        return { ok: true, swimlaneId: context.swimlaneId, pinned: Boolean(swimlane.pinned) };
      } catch (error) {
        try {
          reconcileSessionFile(
            this.blackboard,
            context.swimlaneId,
            previousPlacement,
            this.config.controlSurfaceSessionsDir,
            this.config.controlSurfaceArchivedSessionsDir,
          );
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            `Failed to change pin state and restore session-file placement for swimlane ${context.swimlaneId}`,
          );
        }
        throw error;
      }
    });
  }

  reconcileAllSwimlaneSessionFiles(): void {
    reconcileAllSwimlaneSessionFiles(
      this.blackboard,
      this.config.controlSurfaceSessionsDir,
      this.config.controlSurfaceArchivedSessionsDir,
    );
  }

  requireRestorableSwimlane(swimlaneId: string): SwimlaneRow {
    const row = getSwimlaneById(this.blackboard, swimlaneId);
    if (!row) throw new Error(`Swimlane ${swimlaneId} does not exist`);
    this.assertValidPersistedSession(row);
    return row;
  }

  async reopenSwimlane(context: SwimlaneOperationContext): Promise<ManagedSwimlane> {
    return this.withOperation(context, async () => {
      const row = getSwimlaneById(this.blackboard, context.swimlaneId);
      if (!row) throw new Error(`Swimlane ${context.swimlaneId} does not exist`);
      if (row.status !== "closed" && row.status !== "crashed") {
        throw new Error("Swimlane is neither closed nor crashed");
      }
      this.assertValidPersistedSession(row);
      const previousPlacement = row.status === "closed" && !row.pinned ? "archived" : "active";

      const stale = this.swimlanes.get(context.swimlaneId);
      if (stale) await this.disposeManagedSwimlane(stale);

      try {
        reconcileSessionFile(
          this.blackboard,
          context.swimlaneId,
          "active",
          this.config.controlSurfaceSessionsDir,
          this.config.controlSurfaceArchivedSessionsDir,
        );

        reopenSwimlaneRows(this.blackboard, context.swimlaneId, new Date().toISOString());
        const reopened = getSwimlaneById(this.blackboard, context.swimlaneId);
        if (!reopened) throw new Error(`Reopened swimlane disappeared: ${context.swimlaneId}`);
        const managed = this.rehydrateSwimlane(reopened);

        this.wsHub.broadcast({
          type: "swimlanes_changed",
          reason: "reopened",
          swimlaneId: context.swimlaneId,
          swimlaneName: row.name,
        });
        return managed;
      } catch (error) {
        const failed = this.swimlanes.get(row.id);
        if (failed) this.removeManagedSwimlane(failed);
        try {
          this.blackboard
            .prepare(
              `UPDATE swimlanes SET status = ?, closed_at = ?, close_reason = ?, sort_order = ?,
              runtime_instance_id = ?, pid = ?, last_event_at = ? WHERE id = ?`,
            )
            .run(
              row.status,
              row.closed_at,
              row.close_reason,
              row.sort_order,
              row.runtime_instance_id,
              row.pid,
              row.last_event_at,
              row.id,
            );
          reconcileSessionFile(
            this.blackboard,
            row.id,
            previousPlacement,
            this.config.controlSurfaceSessionsDir,
            this.config.controlSurfaceArchivedSessionsDir,
          );
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            `Failed to reopen swimlane ${row.id} and restore its session file`,
          );
        }
        throw error;
      }
    });
  }

  private assertValidPersistedSession(row: SwimlaneRow): void {
    requireSessionFile(
      { swimlaneId: row.id, sessionFile: row.session_file },
      this.config.controlSurfaceSessionsDir,
      this.config.controlSurfaceArchivedSessionsDir,
    );
  }

  private async finalizeSwimlaneCloseWithinOperation(swimlaneId: string): Promise<void> {
    const row = getSwimlaneById(this.blackboard, swimlaneId);
    if (!row) throw new Error(`Swimlane not found: ${swimlaneId}`);

    const managed = this.swimlanes.get(swimlaneId);
    try {
      if (managed) await this.quiesceManagedSession(managed);
      await terminateDownstreamSessions(this.blackboard, swimlaneId);
      if (row.status !== "closed")
        closeSwimlaneRows(this.blackboard, swimlaneId, new Date().toISOString());
    } catch (error) {
      if (managed) this.restoreManagedAfterFailedClose(managed);
      throw error;
    }
    if (managed) this.removeManagedSwimlane(managed);

    try {
      reconcileSwimlaneSessionFile(
        this.blackboard,
        swimlaneId,
        this.config.controlSurfaceSessionsDir,
        this.config.controlSurfaceArchivedSessionsDir,
      );
    } finally {
      this.wsHub.broadcast({
        type: "swimlanes_changed",
        reason: "closed",
        swimlaneId,
        swimlaneName: row.name,
      });
      this.wsHub.broadcast({
        type: "status_changed",
        subsystem: "swimlane",
        timestamp: new Date().toISOString(),
      });
      this.log(`${managed?.type ?? row.type} swimlane "${row.name}" (${swimlaneId}) closed`);
    }
  }

  private async quiesceManagedSession(managed: ManagedSwimlane): Promise<void> {
    await managed.queue.stopAndWait();
    let settlementError: unknown;
    try {
      await managed.runtime?.session.waitForIdle();
    } catch (error) {
      settlementError = error;
    }
    try {
      const disposalError = await this.disposeManagedRuntime(managed);
      if (settlementError) throw settlementError;
      if (disposalError) throw disposalError;
    } finally {
      managed.closeRequested = undefined;
    }
  }

  private async disposeManagedRuntime(managed: ManagedSwimlane): Promise<unknown> {
    const runtime = managed.runtime;
    if (!runtime) return undefined;
    let gracefulError: unknown;
    try {
      await runtime.dispose();
    } catch (error) {
      gracefulError = error;
      try {
        runtime.session.dispose();
      } catch (forcedError) {
        this.log(
          `Pi runtime shutdown remains unconfirmed: ${forcedError instanceof Error ? forcedError.message : String(forcedError)}`,
        );
        throw error;
      }
    }
    try {
      managed.unsubscribe();
    } catch {}
    managed.runtime = null;
    return gracefulError;
  }

  private restoreManagedAfterFailedClose(managed: ManagedSwimlane): void {
    managed.closeRequested = undefined;
    if (!managed.queue.isStopped()) {
      managed.queue.restoreAdmission();
    } else if (!managed.runtime && managed.swimlaneId) {
      this.attachQueue(managed, managed.state);
    }
  }

  recoverFailedToolClose(swimlaneId: string): void {
    const managed = this.swimlanes.get(swimlaneId);
    if (!managed) return;
    this.restoreManagedAfterFailedClose(managed);
  }

  private removeManagedSwimlane(managed: ManagedSwimlane): void {
    this.swimlanes.delete(managed.swimlaneId);
    this.toolDisplayCache.deleteSwimlane(managed.swimlaneId);
    if (this.primaryDefault === managed) this.primaryDefault = undefined;
  }

  private async disposeManagedSwimlane(managed: ManagedSwimlane): Promise<void> {
    await this.quiesceManagedSession(managed);
    this.removeManagedSwimlane(managed);
  }

  private readonly creatingNames = new Set<string>();

  async createDefault(
    customTools: CreateInput["customTools"],
    sessionUser: string | null,
  ): Promise<ManagedSwimlane> {
    return this.spawn(
      "default",
      {
        name: "flitterbot",
        cwd: this.config.projectsDir,
        userId: sessionUser,
        customTools,
      },
      true,
    );
  }

  async create(type: SwimlaneType, input: CreateInput): Promise<ManagedSwimlane> {
    return this.spawn(type, input, false);
  }

  private async spawn(
    type: SwimlaneType,
    input: CreateInput,
    primary: boolean,
  ): Promise<ManagedSwimlane> {
    const config = this.config;
    let name = input.name;
    while (this.creatingNames.has(name.toLowerCase()) || getSwimlaneByName(this.blackboard, name)) {
      name = nextSwimlaneName(name);
    }
    const prepared = prepareNewPiSession(input.cwd, config.controlSurfaceSessionsDir, input.fork);
    const { sessionManager } = prepared;
    const id = sessionManager.getSessionId();
    this.creatingNames.add(name.toLowerCase());
    let managed: ManagedSwimlane | undefined;
    let created: Awaited<ReturnType<typeof createFlitterbotAgent>> | undefined;
    let previous: SwimlaneRow[] = [];
    let committed = false;
    try {
      const customTools =
        typeof input.customTools === "function" ? input.customTools(id) : (input.customTools ?? []);
      created = await createFlitterbotAgent({
        customTools,
        type,
        cwd: input.cwd,
        sessionManager,
        resume: !!input.fork,
        orchestratorContext:
          type === "orchestrator"
            ? { swimlaneName: name, swimlaneId: id, repoPath: input.repoPath ?? undefined }
            : undefined,
      });
      const session = created.runtime.session;
      const state = new SwimlaneState();
      state.initialize(id, session.sessionFile, session.messages.length);
      managed = this.buildManagedSession(created, state, type, id, name);
      const row = {
        id,
        name,
        type,
        userId: input.userId ?? null,
        runtimeInstanceId: this.runtimeInstanceId,
        pid: process.pid,
        sessionFile: session.sessionFile,
        cwd: input.cwd,
        repoPath: input.repoPath,
        worktreePath: input.worktreePath,
        baseBranch: input.baseBranch,
        agentDir: config.piAgentDir,
        modelProvider: created.modelInfo.provider,
        modelId: created.modelInfo.id,
        thinkingLevel: created.modelInfo.thinkingLevel,
        createdAt: managed.createdAt,
        lastEventAt: new Date().toISOString(),
      };
      prepared.assertOwned();
      if (primary) {
        const replacement = replaceDefaultSwimlane(
          this.blackboard,
          { ...row, type: "default" },
          { closedAt: row.lastEventAt, closeReason: "restart" },
        );
        previous = replacement.previous;
        managed.swimlaneName = replacement.swimlane.name;
        this.primaryDefault = managed;
      } else {
        managed.swimlaneName = insertSwimlane(this.blackboard, row).name;
      }
      committed = true;
      this.swimlanes.set(id, managed);
    } catch (error) {
      if (managed) await this.disposeUnpublishedManaged(managed);
      else if (created)
        await created.runtime.dispose().catch(() => created?.runtime.session.dispose());
      throw error;
    } finally {
      this.creatingNames.delete(name.toLowerCase());
      try {
        prepared.finish(committed);
      } catch (error) {
        this.log(`Pi session cleanup failed for ${id}: ${error}`);
      }
    }

    if (primary) {
      for (const row of previous) {
        const old = this.swimlanes.get(row.id);
        if (!old) continue;
        this.removeManagedSwimlane(old);
        try {
          await this.quiesceManagedSession(old);
        } catch (error) {
          this.log(`failed to dispose replaced default runtime ${row.id}: ${error}`);
        }
      }
      this.archiveDefaultSessionFiles(previous.map((row) => row.id));
    }
    this.log(`${type} swimlane "${managed.swimlaneName}" created (${id})`);
    this.logResourceMessages(type, created.resourceMessages);
    return managed;
  }

  rehydrateSwimlane(row: SwimlaneRow): ManagedSwimlane {
    const existing = this.swimlanes.get(row.id);
    if (existing) return existing;

    if (row.status === "closed") throw new Error(`Cannot rehydrate closed swimlane ${row.id}`);
    this.assertValidPersistedSession(row);
    const state = new SwimlaneState();
    state.initialize(row.id, row.session_file ?? undefined, 0);

    const managed: ManagedSwimlane = {
      runtime: null,
      queue: null!,
      state,
      type: row.type,
      swimlaneId: row.id,
      swimlaneName: row.name,
      createdAt: row.created_at,
      modelInfo: {
        provider: row.model_provider ?? "unknown",
        id: row.model_id ?? "unknown",
        entryId: "",
        thinkingLevel: isThinkingLevel(row.thinking_level)
          ? row.thinking_level
          : this.config.defaultThinkingLevel,
      },
      unsubscribe: () => {},
      interruptRetryGuard: new InterruptRetryGuard(),
      whatsappRemoteJid: this.findLatestWhatsAppRemoteJid(row.id),
    };

    this.attachQueue(managed, state);

    upsertSwimlaneRuntime(this.blackboard, {
      id: row.id,
      status: row.status === "active" ? "waiting_for_user" : row.status,
      runtimeInstanceId: this.runtimeInstanceId,
      pid: process.pid,
      sessionFile: row.session_file,
      cwd: row.cwd,
      createdAt: row.created_at,
      lastEventAt: new Date().toISOString(),
    });

    this.swimlanes.set(row.id, managed);
    if (row.type === "default" && row.sort_order === null && !this.primaryDefault)
      this.primaryDefault = managed;
    this.log(`rehydrated dormant ${row.type} swimlane "${row.name}" (${row.id})`);
    return managed;
  }

  async activateSwimlane(managed: ManagedSwimlane, customTools?: FlitterbotTool[]): Promise<void> {
    await this.withOperation({ swimlaneId: managed.swimlaneId }, () =>
      this.activateSwimlaneOnce(managed, customTools),
    );
  }

  private async activateSwimlaneOnce(
    managed: ManagedSwimlane,
    customTools?: FlitterbotTool[],
  ): Promise<void> {
    if (managed.runtime) return;

    managed.queue.freezeAdmission();
    try {
      const sessionFile = managed.state.getSnapshot().sessionFile;
      if (!sessionFile) {
        throw new Error(
          `Cannot activate swimlane ${managed.swimlaneId}: no materialized session file`,
        );
      }
      const row = getSwimlaneById(this.blackboard, managed.swimlaneId);
      if (
        !row ||
        row.status === "closed" ||
        row.session_file !== sessionFile ||
        this.swimlanes.get(managed.swimlaneId) !== managed
      ) {
        throw new Error(`Cannot activate stale swimlane ${managed.swimlaneId}`);
      }
      const created = await createFlitterbotAgent({
        customTools: customTools ?? [],
        type: row.type,
        orchestratorContext:
          row.type === "orchestrator"
            ? {
                swimlaneName: managed.swimlaneName,
                swimlaneId: managed.swimlaneId,
                repoPath: row.repo_path ?? undefined,
              }
            : undefined,
        cwd: row.cwd,
        resume: true,
        sessionManager: openPiSession(
          sessionFile,
          this.config.controlSurfaceSessionsDir,
          managed.swimlaneId,
        ),
      });

      const session = created.runtime.session;
      try {
        managed.unsubscribe = this.subscribeManagedSession(managed, session, managed.state);
      } catch (error) {
        await created.runtime.dispose().catch(() => session.dispose());
        throw error;
      }
      managed.runtime = created.runtime;
      managed.modelInfo = created.modelInfo;
      managed.state.initialize(session.sessionId, session.sessionFile, session.messages.length);

      this.log(
        `activated dormant ${row.type} swimlane "${managed.swimlaneName}" (${managed.swimlaneId})`,
      );
      this.logResourceMessages(row.type, created.resourceMessages);
    } finally {
      managed.queue.restoreAdmission();
    }
  }

  private async shutdownSwimlane(swimlaneId: string): Promise<void> {
    await this.withPausedSwimlaneOperation({ swimlaneId }, async (managed) => {
      if (!managed) return;
      await this.quiesceManagedSession(managed);
      this.blackboard
        .prepare(
          `UPDATE swimlanes
           SET runtime_instance_id = NULL, pid = NULL,
               status = CASE WHEN status = 'active' THEN 'waiting_for_user' ELSE status END
           WHERE id = ? AND status != 'closed'`,
        )
        .run(swimlaneId);
      this.removeManagedSwimlane(managed);
      this.log(`${managed.type} swimlane "${managed.swimlaneName}" shut down (${swimlaneId})`);
    });
  }

  async switchSwimlaneCwd(
    swimlaneId: string,
    cwd: string,
    customTools: FlitterbotTool[] = [],
  ): Promise<ManagedSwimlane> {
    return this.withIdleActiveOperation({ swimlaneId }, customTools, async (managed) => {
      const switched = await this.switchSwimlaneCwdWithinOperation(managed, cwd);
      setSwimlaneCwd(this.blackboard, swimlaneId, cwd);
      touchSwimlaneEvent(this.blackboard, swimlaneId, new Date().toISOString(), "waiting_for_user");
      this.wsHub.broadcast({
        type: "swimlanes_changed",
        reason: "cwd_changed",
        swimlaneId,
        swimlaneName: managed.swimlaneName,
      });
      this.wsHub.broadcast({ type: "worktree_changed", swimlaneId });
      this.wsHub.broadcast({
        type: "status_changed",
        subsystem: "swimlane",
        timestamp: new Date().toISOString(),
      });
      return switched;
    });
  }

  private async switchSwimlaneCwdWithinOperation(
    managed: ManagedSwimlane,
    cwd: string,
  ): Promise<ManagedSwimlane> {
    if (managed.type !== "orchestrator")
      throw new Error("cwd switch is only supported for orchestrator swimlanes");
    if (!managed.runtime) throw new Error("Cannot switch cwd for a dormant swimlane");
    if (managed.state.getSnapshot().busy)
      throw new Error("Cannot switch cwd while swimlane is busy");

    const sessionFile = managed.runtime.session.sessionFile;
    if (!sessionFile) throw new Error("Cannot switch cwd for a session without a session file");
    if (!fs.existsSync(sessionFile)) throw new Error(`Session file does not exist: ${sessionFile}`);
    const headerPiSessionId = readPiSessionHeaderId(sessionFile);
    if (headerPiSessionId !== managed.swimlaneId) {
      throw new Error(
        `Session file identity mismatch: expected ${managed.swimlaneId}, found ${headerPiSessionId}`,
      );
    }

    const previousCwd = rewriteSessionHeaderCwd(sessionFile, cwd);

    try {
      const switchResult = await managed.runtime.switchSession(sessionFile);
      if (switchResult.cancelled) {
        if (previousCwd !== undefined) rewriteSessionHeaderCwd(sessionFile, previousCwd);
        throw new Error("cwd switch cancelled by session hook");
      }
    } catch (error) {
      if (previousCwd !== undefined) rewriteSessionHeaderCwd(sessionFile, previousCwd);
      throw error;
    }

    const session = managed.runtime.session;
    if (session.sessionId !== managed.swimlaneId) {
      throw new Error(
        `Pi session identity changed during cwd switch: expected ${managed.swimlaneId}, found ${session.sessionId}`,
      );
    }
    managed.state.initialize(session.sessionId, session.sessionFile, session.messages.length);
    managed.modelInfo = {
      provider: session.model?.provider ?? managed.modelInfo.provider,
      id: session.model?.id ?? managed.modelInfo.id,
      entryId: managed.modelInfo.entryId,
      thinkingLevel: session.thinkingLevel,
    };

    try {
      managed.unsubscribe();
    } catch {}
    managed.unsubscribe = this.subscribeManagedSession(managed, session, managed.state);

    this.toolDisplayCache.invalidateSwimlane(managed.swimlaneId);
    this.log(
      `switched cwd for swimlane "${managed.swimlaneName}" (${managed.swimlaneId}) to ${cwd}`,
    );
    return managed;
  }

  async resetDefault(
    customTools: CreateInput["customTools"],
    sessionUser: string | null,
  ): Promise<ManagedSwimlane> {
    const previousId = this.primaryDefault?.swimlaneId;
    const replacement = await this.createDefault(customTools, sessionUser);
    this.log(`default swimlane reset: ${previousId ?? "none"} → ${replacement.swimlaneId}`);
    return replacement;
  }

  async disposeAll(): Promise<void> {
    await Promise.all(Array.from(this.swimlanes.keys()).map((id) => this.shutdownSwimlane(id)));
    this.primaryDefault = undefined;
  }

  buildSwimlanePrompt(
    currentMessage: string,
    swimlaneName: string,
    swimlaneId: string,
    agentMessage?: string,
    bootstrapMessage?: string,
  ): string {
    return formatSwimlanePrompt(
      [currentMessage],
      swimlaneName,
      swimlaneId,
      agentMessage,
      bootstrapMessage,
    );
  }

  private logResourceMessages(type: SwimlaneType, messages: string[]): void {
    for (const message of messages) this.log(`pi-agent (${type}): ${message}`);
  }

  private findLatestWhatsAppRemoteJid(swimlaneId: string): string | undefined {
    const rows = this.blackboard.all<{ metadata: string | null }>(
      `SELECT metadata
       FROM messages
       WHERE swimlane_id = ?
         AND metadata IS NOT NULL
       ORDER BY datetime(created_at) DESC
       LIMIT 100`,
      swimlaneId,
    );

    for (const row of rows) {
      if (!row.metadata) continue;
      try {
        const metadata = JSON.parse(row.metadata) as MessageMetadata;
        const remoteJid = metadata.remote_jid;
        if (typeof remoteJid === "string" && remoteJid.trim()) {
          return remoteJid;
        }
      } catch {}
    }
    return undefined;
  }

  private attachQueue(managed: ManagedSwimlane, state: SwimlaneState): void {
    const processCallback = this.processCallback;
    const previousVersion = managed.queue?.getSnapshot().version;
    managed.queue = new TurnQueue({
      initialVersion: previousVersion === undefined ? 0 : previousVersion + 1,
      process: (item, onAccepted) => processCallback(managed, item, false, onAccepted),
      steer: (item) => processCallback(managed, item, true),
      canSteer: () => managed.runtime?.session.isStreaming ?? false,
      onChanged: (snapshot) => {
        this.wsHub.broadcast({
          type: "turn_queue_changed",
          swimlaneId: managed.swimlaneId,
          ...snapshot,
        });
      },
      onItemStart: (item) => {
        state.setBusy(true, item);
        this.wsHub.broadcast({
          type: "status_changed",
          subsystem: "swimlane",
          timestamp: new Date().toISOString(),
        });
        this.wsHub.broadcast({
          type: "queue_item_start",
          item,
          swimlaneId: managed.swimlaneId,
        });
      },
      onItemEnd: (item, error, steered) => {
        if (!steered) {
          state.setBusy(false);
          this.wsHub.broadcast({
            type: "status_changed",
            subsystem: "swimlane",
            timestamp: new Date().toISOString(),
          });
        }

        if (error) {
          const apiErr = error instanceof Error ? (error as ApiError) : undefined;
          const detail = apiErr
            ? `${apiErr.message}${apiErr.status ? ` [status=${apiErr.status}]` : ""}${apiErr.body ? ` body=${JSON.stringify(apiErr.body).slice(0, 200)}` : ""}`
            : String(error);
          this.log(
            `queue item ${item.id} failed (${managed.type} ${managed.swimlaneId}): ${detail}`,
          );
        }
        this.wsHub.broadcast({
          type: "queue_item_end",
          itemId: item.id,
          ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}),
          swimlaneId: managed.swimlaneId,
        });

        if (
          !steered &&
          managed.closeRequested?.requestedBy === "tool" &&
          !managed.closeRequested.finalizationStarted
        ) {
          const request = managed.closeRequested;
          request.finalizationStarted = true;
          queueMicrotask(() => {
            void this.finalizeSwimlaneClose(request.swimlaneId).catch((closeError) => {
              this.recoverFailedToolClose(request.swimlaneId);
              this.log(
                `swimlane close finalization failed for ${request.swimlaneId}: ${closeError instanceof Error ? closeError.message : String(closeError)}`,
              );
              this.wsHub.broadcast({
                type: "error",
                message: `Swimlane close failed: ${closeError instanceof Error ? closeError.message : String(closeError)}`,
                swimlaneId: request.swimlaneId,
              });
            });
          });
        }
      },
    });
    if (previousVersion !== undefined) {
      this.wsHub.broadcast({
        type: "turn_queue_changed",
        swimlaneId: managed.swimlaneId,
        ...managed.queue.getSnapshot(),
      });
    }
  }

  private subscribeManagedSession(
    managed: ManagedSwimlane,
    session: AgentSessionRuntime["session"],
    state: SwimlaneState,
  ): () => void {
    const unsubscribeSession = subscribeToPiSession(
      session,
      state,
      this.blackboard,
      this.wsHub,
      this.toolDisplayCache,
      managed.swimlaneName,
      {
        onAgentEnd: (lastAssistantMessage) => {
          managed.pendingAssistantMessage = lastAssistantMessage ?? undefined;
        },
        onAgentSettled: () => {
          managed.interruptRetryGuard.restore(session);
          this.transitionAfterAgentSettlement(managed);
        },
      },
    );
    const unsubscribeAdmission = session.agent.subscribe(async (event, signal) => {
      if (event.type === "agent_start") {
        managed.interruptRetryGuard.restoreForRun(session, signal);
        return;
      }
      if (event.type !== "turn_end" || event.message.role !== "assistant") return;
      await managed.queue.admitPendingSteering();
    });
    return () => {
      unsubscribeAdmission();
      unsubscribeSession();
    };
  }

  private transitionAfterAgentSettlement(managed: ManagedSwimlane): void {
    try {
      const row = this.blackboard.get<{ count: number }>(
        `SELECT COUNT(*) as count FROM sessions
         WHERE swimlane_id = ? AND status = 'working' AND agent_managed = 1`,
        managed.swimlaneId,
      );
      const status = (row?.count ?? 0) > 0 ? "waiting_for_sessions" : "waiting_for_user";
      setSwimlaneStatus(this.blackboard, managed.swimlaneId, status);
      this.wsHub.broadcast({
        type: "status_changed",
        subsystem: "swimlane",
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      this.log(
        `swimlane settlement transition failed for ${managed.swimlaneId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private archiveDefaultSessionFiles(previousIds: readonly string[]): void {
    for (const swimlaneId of previousIds) {
      try {
        reconcileSessionFile(
          this.blackboard,
          swimlaneId,
          "archived",
          this.config.controlSurfaceSessionsDir,
          this.config.controlSurfaceArchivedSessionsDir,
        );
      } catch (error) {
        this.log(
          `failed to archive prior default swimlane ${swimlaneId}; next startup will retry: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  private async disposeUnpublishedManaged(managed: ManagedSwimlane): Promise<void> {
    try {
      managed.unsubscribe();
    } catch {}
    await managed.runtime?.dispose().catch(() => managed.runtime?.session.dispose());
    managed.runtime = null;
  }

  private buildManagedSession(
    created: Awaited<ReturnType<typeof createFlitterbotAgent>>,
    state: SwimlaneState,
    type: SwimlaneType,
    swimlaneId: string,
    swimlaneName: string,
  ): ManagedSwimlane {
    const session = created.runtime.session;
    const managed: ManagedSwimlane = {
      runtime: created.runtime,
      queue: null!,
      state,
      type,
      swimlaneId,
      swimlaneName,
      createdAt:
        session.sessionManager.getHeader()?.timestamp ?? new Date(this.startedAt).toISOString(),
      modelInfo: created.modelInfo,
      unsubscribe: null!,
      interruptRetryGuard: new InterruptRetryGuard(),
      whatsappRemoteJid: this.findLatestWhatsAppRemoteJid(swimlaneId),
    };

    this.attachQueue(managed, state);
    managed.unsubscribe = this.subscribeManagedSession(managed, session, state);

    return managed;
  }
}
