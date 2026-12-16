import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

if (process.argv[2] !== "--fixture") {
  test("Pi swimlane lifecycle in an isolated home", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "swimlane-lifecycle-"));
    try {
      execFileSync(process.execPath, [import.meta.filename, "--fixture"], {
        cwd: home,
        env: { HOME: home, PATH: process.env.PATH, OPENAI_API_KEY: "test-only", PI_OFFLINE: "1" },
        timeout: 60000,
      });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
} else {
  assert.equal(fs.realpathSync(os.homedir()), process.cwd());
  assert.ok(path.basename(process.cwd()).startsWith("swimlane-lifecycle-"));
  globalThis.fetch = async () => {
    throw new Error("Network disabled in fixture");
  };
  const { openBlackboard } = await import("../blackboard/db.ts");
  const { BLACKBOARD_PATH } = await import("../paths.ts");
  const { withConfiguration } = await import("../config/documents.ts");
  const { loadConfig } = await import("../config/load-config.ts");
  const { ControlSurfaceRuntime } = await import("../runtime.ts");
  const { getSwimlaneById } = await import("../blackboard/swimlanes.ts");
  const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
  const { readPiSessionHeaderId } = await import("./session-file.ts");

  openBlackboard(BLACKBOARD_PATH).close();
  await withConfiguration(
    "runtime-config",
    (document) => document.syncAndRead(),
    () => ({
      controlSurfaceHost: "localhost",
      controlSurfacePort: 1234,
      controlSurfaceToken: "fixture",
      models: [{ id: "test", label: "Test", provider: "openai", modelId: "gpt-4o" }],
      defaultModel: "test",
      defaultThinkingLevel: "off",
      piTransport: "sse",
      stallMinutes: 15,
      toolTimeoutMinutes: 4,
      whatsappAuthDir: "~/auth",
      whatsappSocketPath: "~/socket",
      whatsappPidPath: "~/pid",
      whatsappCliPath: "~/cli",
      whatsappDaemonPath: "~/daemon",
      whatsappEnabled: false,
      wipeStreamsOnStart: false,
      shortcuts: {},
      claudeCliCommand: "false",
      projectsDir: "~/projects",
      defaultAgentFirstMessage: "",
      tmuxEnabled: false,
      extraSkillPaths: [],
      learningsNotePath: "~/note",
      harness: "codex",
    }),
  );
  const config = await loadConfig();
  fs.writeFileSync(config.memoryPath, "");
  const runtime = new ControlSurfaceRuntime(config);
  const manager = runtime.swimlaneManager;
  const db = runtime.blackboard;
  const files = () => fs.readdirSync(config.controlSurfaceSessionsDir).sort();
  function check(id: string) {
    const row = getSwimlaneById(db, id);
    assert.ok(row?.session_file && row.model_id);
    assert.equal(readPiSessionHeaderId(row.session_file), id);
    assert.equal(manager.get(id)?.runtime?.session.sessionId, id);
    assert.equal(manager.get(id)?.state.getSnapshot().id, id);
    return row.session_file;
  }
  try {
    const first = await manager.createDefault([], "owner");
    check(first.swimlaneId);
    const before = files();
    db.exec(
      "CREATE TRIGGER fail_insert BEFORE INSERT ON swimlanes BEGIN SELECT RAISE(ABORT,'fixture failure'); END",
    );
    await assert.rejects(manager.resetDefault([], "owner"), /fixture failure/);
    assert.equal(manager.getDefault(), first);
    assert.equal(getSwimlaneById(db, first.swimlaneId)?.status, "waiting_for_user");
    assert.deepEqual(files(), before);
    db.exec("DROP TRIGGER fail_insert");
    const replacement = await manager.resetDefault([], "owner");
    assert.notEqual(replacement.swimlaneId, first.swimlaneId);
    check(replacement.swimlaneId);
    assert.equal(manager.get(first.swimlaneId), undefined);
    assert.equal(getSwimlaneById(db, first.swimlaneId)?.status, "closed");

    let unrelated = "";
    await assert.rejects(
      manager.create("orchestrator", {
        name: "failed",
        cwd: config.projectsDir,
        customTools(id) {
          unrelated = path.join(
            config.controlSurfaceSessionsDir,
            files().find((file) => file.endsWith(`_${id}.jsonl`))!,
          );
          fs.unlinkSync(unrelated);
          fs.writeFileSync(unrelated, "unrelated");
          throw new Error("setup failed");
        },
      }),
      /setup failed/,
    );
    assert.equal(fs.readFileSync(unrelated, "utf8"), "unrelated");
    fs.unlinkSync(unrelated);
    assert.equal(manager.list().length, 1);
    assert.equal(db.get<{ n: number }>("SELECT count(*) n FROM swimlanes")?.n, 2);

    const empty = await runtime.createSwimlaneProgrammatic({
      name: "recover",
      sourceSwimlaneId: replacement.swimlaneId,
    });
    const emptyFile = check(empty.id);
    assert.equal(manager.get(empty.id)?.runtime?.session.messages.length, 0);
    const emptyContent = fs.readFileSync(emptyFile, "utf8");
    assert.ok(!emptyContent.includes('"type":"message"'));
    await manager.finalizeSwimlaneClose(empty.id);
    const archived = getSwimlaneById(db, empty.id)!;
    assert.ok(archived.session_file);
    fs.unlinkSync(archived.session_file);
    await assert.rejects(runtime.reopenSwimlane(empty.id), /session file is missing/i);
    assert.equal(manager.get(empty.id), undefined);
    assert.deepEqual(getSwimlaneById(db, empty.id), archived);
    assert.equal(fs.existsSync(emptyFile), false);
    assert.equal(fs.existsSync(archived.session_file), false);
    fs.writeFileSync(archived.session_file, emptyContent.replace(empty.id, replacement.swimlaneId));
    await assert.rejects(runtime.reopenSwimlane(empty.id), /identity mismatch/);
    assert.equal(manager.get(empty.id), undefined);
    assert.equal(getSwimlaneById(db, empty.id)?.status, "closed");
    assert.equal(getSwimlaneById(db, empty.id)?.sort_order, archived.sort_order);
    fs.writeFileSync(archived.session_file, emptyContent);
    await runtime.reopenSwimlane(empty.id);
    await manager.activateSwimlane(manager.get(empty.id)!);
    check(empty.id);
    assert.equal(manager.get(empty.id)?.runtime?.session.messages.length, 0);

    const pending = manager.create("orchestrator", {
      name: "empty",
      cwd: config.projectsDir,
      userId: "owner",
      customTools(id) {
        assert.equal(getSwimlaneById(db, id), null);
        assert.equal(manager.get(id), undefined);
        const file = files().find((file) => file.endsWith(`_${id}.jsonl`));
        assert.ok(file);
        assert.equal(readPiSessionHeaderId(path.join(config.controlSurfaceSessionsDir, file)), id);
        return [];
      },
    });
    assert.equal(
      runtime.getStatus().swimlanes.some((row) => row.name === "empty"),
      false,
    );
    const lane = await pending;
    const id = lane.swimlaneId;
    const file = check(id);
    assert.equal(runtime.getStatus().swimlanes.find((row) => row.id === id)?.messageCount, 0);
    assert.equal(db.get<{ n: number }>("SELECT count(*) n FROM messages")?.n, 0);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const session = lane.runtime!.session;
    assert.equal(session.messages.length, 0);
    session.agent.streamFunction = (model) => {
      const stream = createAssistantMessageEventStream();
      const message = {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "ok" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        timestamp: Date.now(),
        stopReason: "stop" as const,
        usage: {
          input: 1,
          output: 1,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };
      stream.push({ type: "start", partial: message });
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    };
    await session.prompt("first prompt");
    const original = fs.readFileSync(file, "utf8");
    const entries = original
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(entries.filter((e) => e.type === "session").length, 1);
    assert.deepEqual(
      entries.filter((e) => e.type === "message").map((e) => e.message.role),
      ["system", "user", "assistant"],
    );
    assert.equal(entries.at(-1).message.stopReason, "stop");
    const beforeFork = files();
    runtime.requestSwimlaneModelChange(id, { modelId: "test" });
    assert.equal(
      runtime.getStatus().swimlanes.find((row) => row.id === id)?.pendingModelId,
      "test",
    );
    await lane.queue.waitForIdle();
    assert.equal(lane.pendingModelRequest, undefined);
    db.exec(
      "CREATE TRIGGER fail_insert BEFORE INSERT ON swimlanes BEGIN SELECT RAISE(ABORT,'fork failure'); END",
    );
    await assert.rejects(runtime.forkSwimlane(id), /fork failure/);
    assert.deepEqual(files(), beforeFork);
    db.exec("DROP TRIGGER fail_insert");
    const fork = await runtime.forkSwimlane(id);
    assert.notEqual(fork.id, id);
    check(fork.id);
    assert.equal(getSwimlaneById(db, fork.id)?.user_id, "owner");
    assert.equal(manager.get(fork.id)?.runtime?.session.messages.length, session.messages.length);
    assert.equal(fs.readFileSync(file, "utf8"), original);

    await manager.finalizeSwimlaneClose(id);
    await runtime.reopenSwimlane(id);
    const restored = manager.get(id)!;
    await manager.activateSwimlane(restored);
    check(id);
    assert.equal(restored.runtime?.session.messages.length, session.messages.length);
    const { insertSession, getSessionById, markSessionEnded, updateSessionStop } = await import(
      "../blackboard/query-sessions.ts"
    );
    const other = await manager.create("default", {
      name: "other",
      cwd: config.projectsDir,
      userId: "other",
    });
    const oldId = replacement.swimlaneId;
    for (const [child, parent] of [
      ["working", oldId],
      ["idle", oldId],
      ["ended", oldId],
      ["other", other.swimlaneId],
      ["unowned", undefined],
      ["orchestrator", id],
      ["historical", first.swimlaneId],
    ] as const) {
      insertSession(db, {
        session_id: child,
        agent_managed: true,
        tmux_session: `tmux-${child}`,
        swimlane_id: parent,
      });
    }
    updateSessionStop(db, "idle");
    markSessionEnded(db, "ended", "completed");
    const { persistInboundMessage } = await import("../blackboard/query-messages.ts");
    const history = persistInboundMessage(db, {
      source: "web",
      content: "before reset",
      swimlaneId: oldId,
    });
    const children = () => db.all("SELECT * FROM sessions ORDER BY session_id");
    const originalChildren = children();
    const previousFiles = files();
    db.exec(
      "CREATE TRIGGER fail_handoff AFTER UPDATE OF swimlane_id ON sessions BEGIN SELECT RAISE(ABORT,'handoff failed'); END",
    );
    await assert.rejects(manager.resetDefault([], "owner"), /handoff failed/);
    db.exec("DROP TRIGGER fail_handoff");
    assert.equal(manager.getDefault(), replacement);
    assert.equal(getSwimlaneById(db, oldId)?.status, "waiting_for_user");
    assert.deepEqual(children(), originalChildren);
    assert.deepEqual(files(), previousFiles);
    const next = await manager.resetDefault([], "owner");
    const nextId = next.swimlaneId;
    check(nextId);
    assert.equal(
      db.get<{ swimlane_id: string }>("SELECT swimlane_id FROM messages WHERE id = ?", history.id)
        ?.swimlane_id,
      oldId,
    );
    for (const child of ["working", "idle"]) {
      const row = getSessionById(db, child);
      assert.equal(row?.swimlaneId, nextId);
      assert.equal(row?.tmuxSession, `tmux-${child}`);
    }
    assert.equal(getSessionById(db, "ended")?.swimlaneId, oldId);
    assert.equal(getSessionById(db, "other")?.swimlaneId, other.swimlaneId);
    assert.equal(getSessionById(db, "unowned")?.swimlaneId, null);
    assert.equal(getSessionById(db, "orchestrator")?.swimlaneId, id);
    assert.equal(getSessionById(db, "historical")?.swimlaneId, first.swimlaneId);
    next.runtime!.session.agent.streamFunction = session.agent.streamFunction;
    assert.ok(next.queue.pause());
    assert.deepEqual(runtime.handleHook("stop", { session_id: "working", swimlane_id: oldId }), {
      ok: true,
    });
    assert.equal(next.queue.getDepth(), 1);
    assert.equal(other.queue.getDepth(), 0);
    const notification = db.get<{ swimlane_id: string; metadata: string }>(
      "SELECT swimlane_id,metadata FROM messages WHERE source='hook'",
    );
    assert.equal(notification?.swimlane_id, nextId);
    assert.equal(JSON.parse(notification!.metadata).swimlane_id, nextId);
    next.queue.resume();
    await next.queue.waitForIdle();
    assert.equal(getSessionById(db, "working")?.status, "idle");
    await manager.disposeAll();
    manager.reconcileAllSwimlaneSessionFiles();
    const dormant = manager.rehydrateSwimlane(manager.requireRestorableSwimlane(id));
    assert.equal(dormant.runtime, null);
    await manager.activateSwimlane(dormant);
    assert.equal(check(id), file);
    assert.equal(manager.get(id)?.runtime?.session.messages.length, session.messages.length);
  } finally {
    await manager.disposeAll();
    db.close();
  }
}
