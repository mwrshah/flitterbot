import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openBlackboard } from "./blackboard/db.ts";
import {
  reconcileAllSwimlaneSessionFiles,
  reconcileSwimlaneSessionFile,
} from "./swimlanes/session-file-placement.ts";

test("startup and archive reconciliation refuse missing transcripts without changing the recorded path", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "flitterbot-session-placement-"));
  const sessionsDir = path.join(root, "sessions");
  const archivedSessionsDir = path.join(root, "archived-sessions");
  fs.mkdirSync(sessionsDir);
  fs.mkdirSync(archivedSessionsDir);
  const blackboard = openBlackboard(path.join(root, "blackboard.db"));

  try {
    const swimlaneId = "019e91f2-5b5d-7fe2-ab9f-9321f22b8c99";
    const cwd = "/tmp/original-project";
    const startedAt = "2026-06-04T09:24:00.023Z";
    const basename = `2026-06-04T09-23-59-965Z_${swimlaneId}.jsonl`;
    const missingSessionFile = path.join(sessionsDir, basename);
    const archivedSessionFile = path.join(archivedSessionsDir, basename);

    blackboard.run(
      `INSERT INTO swimlanes
         (id, name, type, status, pinned, created_at, session_file, cwd, last_event_at)
       VALUES (?, ?, 'default', 'closed', 0, ?, ?, ?, ?)`,
      swimlaneId,
      "missing-session-file",
      startedAt,
      missingSessionFile,
      cwd,
      startedAt,
    );

    const reconcile = () =>
      reconcileSwimlaneSessionFile(blackboard, swimlaneId, sessionsDir, archivedSessionsDir);
    const startup = () =>
      reconcileAllSwimlaneSessionFiles(blackboard, sessionsDir, archivedSessionsDir);
    const recorded = () =>
      blackboard.get<{ session_file: string }>(
        "SELECT session_file FROM swimlanes WHERE id = ?",
        swimlaneId,
      )?.session_file;
    assert.throws(reconcile, /session file is missing/i);
    assert.throws(startup, /session file is missing/i);
    assert.equal(recorded(), missingSessionFile);
    assert.deepEqual(fs.readdirSync(sessionsDir), []);
    assert.deepEqual(fs.readdirSync(archivedSessionsDir), []);

    const transcript =
      JSON.stringify({ type: "session", version: 3, id: swimlaneId, timestamp: startedAt, cwd }) +
      "\n";
    fs.writeFileSync(missingSessionFile, transcript, { flag: "wx" });
    assert.equal(reconcile().file.status, "moved");
    assert.equal(recorded(), archivedSessionFile);
    assert.equal(fs.readFileSync(archivedSessionFile, "utf8"), transcript);
    assert.equal(reconcile().file.status, "already-placed");
    blackboard.run("UPDATE swimlanes SET status = 'waiting_for_user' WHERE id = ?", swimlaneId);
    fs.unlinkSync(archivedSessionFile);
    assert.throws(startup, /session file is missing/i);
    assert.equal(recorded(), archivedSessionFile);
    assert.equal(fs.existsSync(missingSessionFile), false);
    assert.equal(fs.existsSync(archivedSessionFile), false);
  } finally {
    blackboard.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
