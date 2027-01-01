import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { constants, DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { cutoverBlackboard } from "./blackboard/migrate.ts";
import {
  assertSwimlaneCutoverReady,
  reportSwimlaneCutover,
} from "./blackboard/swimlane-preflight.ts";

import { JSON_DOCUMENT_SCHEMA_SQL } from "./contracts/blackboard.ts";

function fixture(t: TestContext, filename = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(filename, { enableForeignKeyConstraints: false });
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
    INSERT INTO schema_migrations VALUES (26);
    CREATE TABLE streams (
      id TEXT PRIMARY KEY, type TEXT DEFAULT 'work', status TEXT DEFAULT 'open', stream_user TEXT
    );
    CREATE TABLE pi_sessions (
      pi_session_id TEXT PRIMARY KEY, stream_id TEXT REFERENCES streams(id),
      role TEXT DEFAULT 'orchestrator', session_user TEXT, status TEXT DEFAULT 'active',
      started_at TEXT DEFAULT '2026-11-23T00:00:00Z', ended_at TEXT, end_reason TEXT, session_file TEXT
    );
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY, stream_id TEXT REFERENCES streams(id),
      pi_session_id TEXT REFERENCES pi_sessions(pi_session_id)
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY, stream_id TEXT REFERENCES streams(id),
      pi_session_id TEXT REFERENCES pi_sessions(pi_session_id)
    );
    CREATE TABLE message_id_map (server_id TEXT PRIMARY KEY, agent_id TEXT, pi_session_id TEXT);
    ${JSON_DOCUMENT_SCHEMA_SQL}
  `);
  return db;
}

function findings(db: DatabaseSync) {
  return reportSwimlaneCutover(db).issues.map(({ code, table, id }) => [code, table, id]);
}

test("offline cutover preserves ownership and history; failed commit restores both SQLite and files", (t) => {
  const db = fixture(t);
  const root = mkdtempSync(path.join(tmpdir(), "swimlane-cutover-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = "019e91f2-5b5d-7fe2-ab9f-9321f22b8c99";
  const source = path.join(root, "sessions", "work.jsonl");
  const target = path.join(root, "archived-sessions", "work.jsonl");
  const child = path.join(root, "sessions", "fork.jsonl");
  mkdirSync(path.dirname(source));
  const history = '{"type":"session","id":"work"}\n{"type":"message","id":"original"}\n';
  const fork = `${JSON.stringify({ type: "session", id: "fork", parentSession: source })}\n`;
  writeFileSync(source, history);
  writeFileSync(child, fork);
  db.exec(`
    CREATE TABLE whatsapp_messages (wa_message_id, remote_jid, body, context_ref, status, created_at);
    CREATE TABLE pending_actions (context_ref, prompt_text, resolution_payload, status, created_at);
    CREATE TABLE user_config (value);
    INSERT INTO streams (id,status) VALUES ('${old}','closed'), ('fork-lane','open');
    INSERT INTO pi_sessions (pi_session_id,stream_id) VALUES ('work','${old}'),('fork','fork-lane');
    INSERT INTO sessions VALUES ('child','${old}',NULL);
    INSERT INTO messages VALUES ('m','${old}','work');
    INSERT INTO message_id_map VALUES ('m','agent',NULL);
  `);
  for (const [table, fields] of Object.entries({
    streams:
      "name,pinned INTEGER DEFAULT 0,created_at,closed_at,repo_path,worktree_path,base_branch",
    pi_sessions:
      "cwd DEFAULT '/tmp',runtime_instance_id,pid,agent_dir,model_provider,model_id,thinking_level,last_prompt_at,last_event_at DEFAULT '2026-01-01',last_datetime_reported_at",
    sessions:
      "tmux_session,cwd DEFAULT '/tmp',project DEFAULT 'test',project_label,model,permission_mode,source,status DEFAULT 'ended',transcript_path,task_description,todoist_task_id,agent_managed,session_end_reason,started_at DEFAULT '2026-01-01',ended_at,last_event_at DEFAULT '2026-01-01',last_tool_started_at",
    messages:
      "source DEFAULT 'web',direction DEFAULT 'inbound',content,sender,metadata,created_at DEFAULT '2026-01-01'",
    message_id_map: "created_at DEFAULT '2026-01-01'",
  })) {
    for (const field of fields.split(",")) db.exec(`ALTER TABLE ${table} ADD COLUMN ${field}`);
  }
  const link = `/streams/${old}?q=1#entry`;
  db.prepare("UPDATE messages SET content=?, metadata=?").run(
    `${link} /api/streams/${old} https://other.test${link}`,
    JSON.stringify({ stream_id: old }),
  );
  const run = (apply: boolean) => cutoverBlackboard(db, root, new Set(), apply);
  const unchanged = () => {
    assert.equal(db.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v, 26);
    assert.equal(db.prepare("SELECT stream_id FROM messages").get()?.stream_id, old);
    assert.equal(readFileSync(source, "utf8"), history);
    assert.equal(readFileSync(child, "utf8"), fork);
    assert.equal(existsSync(target), false);
  };
  run(false);
  unchanged();
  db.setAuthorizer((action, op) =>
    action === constants.SQLITE_TRANSACTION && op === "COMMIT"
      ? constants.SQLITE_DENY
      : constants.SQLITE_OK,
  );
  try {
    assert.throws(() => run(true), /not authorized/);
  } finally {
    db.setAuthorizer(null);
  }
  unchanged();
  run(true);
  for (const table of ["sessions", "messages", "message_id_map"]) {
    assert.equal(db.prepare(`SELECT swimlane_id FROM ${table}`).get()?.swimlane_id, "work");
  }
  assert.equal(db.prepare("SELECT session_id FROM sessions").get()?.session_id, "child");
  const message = db.prepare("SELECT content,metadata FROM messages").get();
  assert.equal(message?.content, `/work?q=1#entry /api/streams/${old} https://other.test${link}`);
  assert.deepEqual(JSON.parse(String(message?.metadata)), { swimlane_id: "work" });
  assert.equal(readFileSync(target, "utf8"), history);
  assert.equal(JSON.parse(readFileSync(child, "utf8")).parentSession, target);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("accepts typed references to surviving lanes and protects defaults per owner", (t) => {
  const db = fixture(t);
  db.exec(`
    INSERT INTO streams (id, type, status, stream_user) VALUES
      ('work', 'work', 'closed', null), ('bob-default', 'defaultStream', 'open', 'bob');
    INSERT INTO pi_sessions (pi_session_id, stream_id, role, session_user, status, ended_at, end_reason)
    VALUES
      ('work-pi', 'work', 'orchestrator', null, 'ended', '2026-11-23T01:00:00Z', 'stream_closed'),
      ('bob-pi', 'bob-default', 'default', 'bob', 'ended', '2026-11-23T01:00:00Z', 'shutdown'),
      ('local-pi', null, 'default', null, 'waiting_for_user', null, null),
      ('alice-pi', null, 'default', 'alice', 'ended', '2026-11-23T01:00:00Z', 'shutdown');
    INSERT INTO sessions VALUES
      ('downstream-id', 'work', 'work-pi'), ('old-hook', 'work', null), ('external', null, null);
    INSERT INTO messages VALUES
      ('explicit', 'work', 'work-pi'), ('default', null, 'local-pi'),
      ('old-stream', 'work', null), ('unscoped', null, null);
    INSERT INTO message_id_map VALUES
      ('explicit', 'a', 'work-pi'), ('default', 'b', null), ('old-stream', 'c', 'work-pi');
  `);

  assert.deepEqual(reportSwimlaneCutover(db), {
    ready: true,
    protectedDefaults: [
      { owner: "alice", piSessionIds: ["alice-pi"] },
      { owner: "bob", piSessionIds: ["bob-pi"] },
      { owner: null, piSessionIds: ["local-pi"] },
    ],
    issues: [],
  });
  assert.doesNotThrow(() => assertSwimlaneCutoverReady(db));
  assert.equal(db.isTransaction, false);
});

test("reports retired defaults, unbound orchestrators and their dependent row IDs", (t) => {
  const db = fixture(t);
  db.exec(`
    INSERT INTO pi_sessions (pi_session_id, role, session_user, status, started_at, ended_at, end_reason)
    VALUES
      ('new-default', 'default', 'alice', 'ended', '2026-11-23T00:00:00.500Z', '2026-11-23T04:00:00Z', 'shutdown'),
      ('old-default', 'default', 'alice', 'ended', '2026-11-23T00:00:00Z', '2026-11-23T00:00:00.250Z', 'shutdown'),
      ('unbound', 'orchestrator', null, 'active', '2026-11-23T00:00:00Z', null, null);
    INSERT INTO sessions VALUES ('downstream', null, 'unbound');
    INSERT INTO messages VALUES ('historical', null, 'old-default');
    INSERT INTO message_id_map VALUES ('historical', 'agent-msg', null);
  `);

  assert.deepEqual(reportSwimlaneCutover(db).protectedDefaults, [
    { owner: "alice", piSessionIds: ["new-default"] },
  ]);
  assert.deepEqual(findings(db), [
    ["retired-default-pi-session", "pi_sessions", "old-default"],
    ["unbound-pi-session", "pi_sessions", "unbound"],
    ["reference-to-unbound-pi-session", "sessions", "downstream"],
    ["reference-to-unbound-pi-session", "messages", "historical"],
    ["reference-to-unbound-pi-session", "message_id_map", "historical"],
  ]);
  assert.throws(
    () => assertSwimlaneCutoverReady(db),
    /blocked by 5 finding\(s\)[\s\S]*"old-default"[\s\S]*V26-CUTOVER-RUNBOOK\.md/,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM pi_sessions").get()?.n, 3);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM message_id_map").get()?.n, 1);
});

test("reports orphaned and contradictory references and streams with missing or multiple parents", (t) => {
  const db = fixture(t);
  db.exec(`
    INSERT INTO streams (id, stream_user) VALUES
      ('one', 'alice'), ('two', null), ('zero', null), ('multiple', null);
    INSERT INTO pi_sessions (pi_session_id, stream_id, session_user) VALUES
      ('one-pi', 'one', 'bob'), ('two-pi', 'two', null),
      ('first', 'multiple', null), ('second', 'multiple', null),
      ('orphan-pi', 'missing', null), ('default-pi', null, null);
    UPDATE pi_sessions SET role = 'default' WHERE pi_session_id = 'default-pi';
    INSERT INTO sessions VALUES
      ('conflict', 'two', 'one-pi'), ('default-conflict', 'one', 'default-pi'),
      ('unknown', 'unknown-stream', 'unknown-parent');
    INSERT INTO messages VALUES
      ('conflict', 'one', 'two-pi'), ('multi', 'multiple', null), ('zero', 'zero', null),
      ('unknown', 'unknown-stream', 'unknown-parent'), ('stream-only', 'one', null);
    INSERT INTO message_id_map VALUES
      ('stream-only', 'agent-1', 'two-pi'), ('missing-message', 'agent-2', 'unknown-parent');
  `);

  assert.deepEqual(findings(db), [
    ["owner-mismatch", "pi_sessions", "one-pi"],
    ["unresolved-stream-id", "pi_sessions", "orphan-pi"],
    ["multiple-pi-parents", "streams", "multiple"],
    ["missing-pi-parent", "streams", "zero"],
    ["contradictory-ids", "sessions", "conflict"],
    ["contradictory-ids", "sessions", "default-conflict"],
    ["unresolved-stream-id", "sessions", "unknown"],
    ["unresolved-pi-session-id", "sessions", "unknown"],
    ["contradictory-ids", "messages", "conflict"],
    ["unresolved-stream-parent", "messages", "multi"],
    ["unresolved-stream-id", "messages", "unknown"],
    ["unresolved-pi-session-id", "messages", "unknown"],
    ["unresolved-stream-parent", "messages", "zero"],
    ["unresolved-pi-session-id", "message_id_map", "missing-message"],
    ["unresolved-message-id", "message_id_map", "missing-message"],
    ["contradictory-ids", "message_id_map", "stream-only"],
  ]);
});

test("protects all plausible defaults when owner or lifecycle evidence is ambiguous", (t) => {
  const db = fixture(t);
  db.exec(`
    INSERT INTO streams (id, type, stream_user) VALUES ('linked', 'defaultStream', 'alice');
    INSERT INTO pi_sessions (pi_session_id, stream_id, role, session_user, status, ended_at, end_reason)
    VALUES
      ('linked-pi', 'linked', 'default', 'alice', 'active', null, null),
      ('unlinked-pi', null, 'default', 'alice', 'active', null, null),
      ('bad-state', null, 'default', 'bob', 'crashed', null, null),
      ('tied-a', null, 'default', null, 'ended', '2026-11-23T01:00:00Z', 'shutdown'),
      ('tied-b', null, 'default', null, 'ended', '2026-11-23T02:00:00Z', 'shutdown'),
      ('no-shutdown', null, 'default', 'charlie', 'ended', '2026-11-23T02:00:00Z', 'clear');
  `);

  const report = reportSwimlaneCutover(db);
  assert.deepEqual(report.protectedDefaults, [
    { owner: "bob", piSessionIds: ["bad-state"] },
    { owner: "alice", piSessionIds: ["linked-pi", "unlinked-pi"] },
    { owner: "charlie", piSessionIds: ["no-shutdown"] },
    { owner: null, piSessionIds: ["tied-a", "tied-b"] },
  ]);
  assert.equal(report.issues.length, 4);
  assert.ok(report.issues.every((issue) => issue.code === "ambiguous-default"));
});

test("uses the caller's transaction and rejects the wrong version or missing v26 settings tables", (t) => {
  const db = fixture(t);
  db.exec("BEGIN IMMEDIATE");
  db.exec("INSERT INTO streams (id) VALUES ('uncommitted')");
  assert.throws(() => assertSwimlaneCutoverReady(db), /missing-pi-parent.*uncommitted/);
  assert.equal(db.isTransaction, true);
  db.exec("ROLLBACK");
  assert.doesNotThrow(() => assertSwimlaneCutoverReady(db));

  db.exec("INSERT INTO schema_migrations VALUES (27)");
  assert.throws(() => assertSwimlaneCutoverReady(db), /schema version 26, found 27/);
  db.exec("DELETE FROM schema_migrations WHERE version = 27");
  db.exec("DROP TABLE message_id_map");
  assert.throws(() => assertSwimlaneCutoverReady(db), /Missing table message_id_map/);
  assert.equal(db.isTransaction, false);
});

test("protects an offline unlinked default that competes with an open linked default", (t) => {
  const db = fixture(t);
  db.exec(`
    INSERT INTO streams (id, type, stream_user) VALUES ('linked', 'defaultStream', 'alice');
    INSERT INTO pi_sessions (pi_session_id, stream_id, role, session_user, status, ended_at, end_reason)
    VALUES
      ('linked-pi', 'linked', 'default', 'alice', 'active', null, null),
      ('shutdown-pi', null, 'default', 'alice', 'ended', '2026-11-23T01:00:00Z', 'shutdown');
  `);

  const report = reportSwimlaneCutover(db);
  assert.deepEqual(report.protectedDefaults, [
    { owner: "alice", piSessionIds: ["linked-pi", "shutdown-pi"] },
  ]);
  assert.deepEqual(findings(db), [["ambiguous-default", "pi_sessions", null]]);
});

test("CLI reads an explicit fixture without changing it or creating a missing database", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "swimlane-preflight-test-"));
  const filename = path.join(dir, "fixture.db");
  const db = fixture(t, filename);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("./blackboard/swimlane-preflight.ts", import.meta.url));
  const run = (database: string) =>
    spawnSync(process.execPath, [cli, database], { encoding: "utf8" });

  const ready = run(filename);
  assert.equal(ready.status, 0, ready.stderr);
  assert.equal(JSON.parse(ready.stdout).ready, true);

  db.exec("INSERT INTO streams (id) VALUES ('needs-parent')");
  const before = readFileSync(filename);
  const blocked = run(filename);
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.equal(JSON.parse(blocked.stdout).issues[0].id, "needs-parent");
  assert.deepEqual(readFileSync(filename), before);

  const missing = path.join(dir, "missing.db");
  const failed = run(missing);
  assert.equal(failed.status, 2);
  assert.equal(existsSync(missing), false);
});
