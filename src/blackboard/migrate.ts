import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { BLACKBOARD_SCHEMA_SQL, BLACKBOARD_SCHEMA_VERSION } from "../contracts/blackboard.ts";
import { planSwimlaneFiles } from "./swimlane-files.ts";
import { rewriteSwimlaneLink } from "./swimlane-links.ts";
import { assertSwimlaneCutoverReady } from "./swimlane-preflight.ts";
import { seedSwimlaneOrder } from "./swimlanes.ts";

const guide = "features/swimlanes/V26-CUTOVER-RUNBOOK.md";

function version(db: DatabaseSync): number {
  if (
    !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get()
  ) {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get()) {
      throw new Error(`Refusing to initialize an unversioned database. See ${guide}.`);
    }
    return 0;
  }
  return Number(db.prepare("SELECT max(version) AS v FROM schema_migrations").get()?.v ?? -1);
}

const addWhatsAppDeliveryLinks = `ALTER TABLE whatsapp_messages ADD COLUMN assistant_message_id TEXT REFERENCES messages(id) ON DELETE SET NULL;`;

export function migrateBlackboard(db: DatabaseSync): number {
  const current = version(db);
  if (current === BLACKBOARD_SCHEMA_VERSION) {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='swimlanes' AND type='table'").get()) {
      throw new Error("Missing swimlanes table in current database");
    }
    return current;
  }
  if (current === 26) {
    assertSwimlaneCutoverReady(db);
    throw new Error(
      `Stop Flitterbot and managed sessions, back up the database and transcripts, then run the offline cutover in ${guide}.`,
    );
  }
  if (current !== 0 && current !== 27)
    throw new Error(`Unsupported schema ${current}; expected local v26–v28. See ${guide}.`);
  db.exec("BEGIN IMMEDIATE");
  try {
    if (version(db) === 27) db.exec(addWhatsAppDeliveryLinks);
    db.exec(BLACKBOARD_SCHEMA_SQL);
    if (
      current === 27 &&
      db
        .prepare(`SELECT 1 FROM swimlanes WHERE type='orchestrator' AND status!='closed'
      GROUP BY pinned, sort_order HAVING count(*) > 1`)
        .get()
    )
      seedSwimlaneOrder(db);
    db.prepare("INSERT OR IGNORE INTO schema_migrations(version) VALUES (?)").run(
      BLACKBOARD_SCHEMA_VERSION,
    );
    db.exec("COMMIT");
    return BLACKBOARD_SCHEMA_VERSION;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function checkDatabase(db: DatabaseSync) {
  if (
    db.prepare("PRAGMA foreign_key_check").get() ||
    db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok"
  ) {
    throw new Error(
      `SQLite integrity check failed. Restore or repair before continuing. See ${guide}.`,
    );
  }
}

function rewriteStoredLinks(db: DatabaseSync, webOrigins: Set<string>) {
  const legacyIds = new Map<string, string>();
  const swimlaneIds = new Set<string>();
  for (const row of db.prepare("SELECT stream_id, pi_session_id FROM pi_sessions").iterate()) {
    swimlaneIds.add(String(row.pi_session_id));
    if (row.stream_id !== null) legacyIds.set(String(row.stream_id), String(row.pi_session_id));
  }
  for (const [oldId, id] of legacyIds) {
    if (oldId !== id && swimlaneIds.has(oldId)) throw new Error(`Ambiguous link identity ${oldId}`);
  }
  const links = { legacyIds, swimlaneIds, webOrigins };
  const unresolved = new Set<string>();
  function text(value: string) {
    return value.replace(
      /(?<![\w./:-])(?:https?:\/\/[^\s/<>"']+)?\/streams(?:\/(?:default|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})?)?(?:[?#][^\s<>"']*)?(?=$|[\s)\]<>"',;!`]|\.(?:\s|$))/gi,
      (href) => {
        const result = rewriteSwimlaneLink(href, links);
        if (result.kind === "unresolved") unresolved.add(result.legacyId);
        return result.kind === "rewritten" ? result.href : href;
      },
    );
  }
  function metadata(value: unknown): unknown {
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) return value.map(metadata);
    if (!value || typeof value !== "object") return value;
    const updated: Record<string, unknown> = Object.create(null);
    for (const [key, raw] of Object.entries(value)) {
      let target = key;
      let item = metadata(raw);
      if (
        ["stream_id", "pi_session_id", "streamId", "piSessionId"].includes(key) &&
        typeof raw === "string"
      ) {
        target = key.includes("_") ? "swimlane_id" : "swimlaneId";
        item = legacyIds.get(raw) ?? raw;
        if (!swimlaneIds.has(String(item))) throw new Error(`Unresolved metadata identity ${raw}`);
      } else if (key === "stream_name") target = "swimlane_name";
      if (target in updated && updated[target] !== item)
        throw new Error(`Conflicting metadata field ${target}`);
      updated[target] = item;
    }
    return updated;
  }
  let changed = 0;
  for (const [table, columns] of Object.entries({
    messages: ["content", "metadata"],
    whatsapp_messages: ["body", "context_ref"],
    pending_actions: ["context_ref", "prompt_text", "resolution_payload"],
    user_config: ["value"],
  })) {
    for (const column of columns) {
      const structured = ["metadata", "resolution_payload", "value", "context_ref"].includes(
        column,
      );
      const update = db.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`);
      const rows = db
        .prepare(
          `SELECT rowid AS k, ${column} AS v, json_valid(${column}) AS valid FROM ${table} WHERE ${column} IS NOT NULL AND (instr(${column},'/streams') OR ${structured ? `instr(${column},'stream') OR instr(${column},'pi_session_id') OR instr(${column},'piSessionId')` : "0"})`,
        )
        .all();
      for (const row of rows) {
        const original = String(row.v);
        let next: string;
        if (structured && row.valid) {
          const parsed = JSON.parse(original);
          next = JSON.stringify(metadata(parsed));
          if (next === JSON.stringify(parsed)) continue;
        } else next = text(original);
        if (next === original) continue;
        update.run(next, row.k!);
        changed++;
      }
    }
  }
  if (unresolved.size)
    throw new Error(`Unresolved swimlane links: ${[...unresolved].join(", ")}. See ${guide}.`);
  return changed;
}

function rebuild(db: DatabaseSync, paths: ReadonlyMap<string, string>) {
  const setPath = db.prepare("UPDATE pi_sessions SET session_file=? WHERE pi_session_id=?");
  for (const [id, file] of paths) setPath.run(file, id);
  db.exec(`
    ALTER TABLE sessions RENAME TO sessions_v26;
    ALTER TABLE messages RENAME TO messages_v26;
    ALTER TABLE message_id_map RENAME TO message_id_map_v26;
    ${addWhatsAppDeliveryLinks}
    ${BLACKBOARD_SCHEMA_SQL}
    INSERT INTO swimlanes (
      id, name, type, status, user_id, pinned, created_at, closed_at, close_reason,
      session_file, cwd, repo_path, worktree_path, base_branch, runtime_instance_id, pid, agent_dir,
      model_provider, model_id, thinking_level, last_prompt_at, last_event_at, last_datetime_reported_at
    ) SELECT p.pi_session_id, coalesce(s.name, 'flitterbot'),
      CASE WHEN s.type='work' THEN 'orchestrator' ELSE 'default' END,
      CASE WHEN s.status='closed' THEN 'closed'
        WHEN p.status='ended' AND p.end_reason='shutdown' THEN 'waiting_for_user'
        WHEN p.status='ended' THEN 'crashed' ELSE p.status END,
      coalesce(s.stream_user,p.session_user),coalesce(s.pinned,0),coalesce(s.created_at,p.started_at),
      s.closed_at,p.end_reason,p.session_file,p.cwd,s.repo_path,s.worktree_path,s.base_branch,p.runtime_instance_id,
      p.pid,p.agent_dir,p.model_provider,p.model_id,p.thinking_level,p.last_prompt_at,p.last_event_at,p.last_datetime_reported_at
    FROM pi_sessions p LEFT JOIN streams s ON s.id=p.stream_id;
    INSERT INTO sessions (session_id,tmux_session,cwd,project,project_label,model,permission_mode,source,
      status,transcript_path,task_description,todoist_task_id,agent_managed,session_end_reason,swimlane_id,
      started_at,ended_at,last_event_at,last_tool_started_at)
    SELECT c.session_id,c.tmux_session,c.cwd,c.project,c.project_label,c.model,c.permission_mode,c.source,
      c.status,c.transcript_path,c.task_description,c.todoist_task_id,c.agent_managed,c.session_end_reason,
      coalesce(c.pi_session_id,p.pi_session_id),c.started_at,c.ended_at,c.last_event_at,c.last_tool_started_at
    FROM sessions_v26 c LEFT JOIN pi_sessions p ON p.stream_id=c.stream_id;
    INSERT INTO messages (id,source,direction,content,sender,swimlane_id,metadata,created_at)
    SELECT m.id,CASE WHEN m.source='stream_outbound' THEN 'swimlane_outbound' ELSE m.source END,
      m.direction,m.content,m.sender,coalesce(m.pi_session_id,p.pi_session_id),m.metadata,m.created_at
    FROM messages_v26 m LEFT JOIN pi_sessions p ON p.stream_id=m.stream_id;
    INSERT INTO message_id_map(server_id,agent_id,swimlane_id,created_at)
    SELECT x.server_id,x.agent_id,coalesce(x.pi_session_id,m.swimlane_id),x.created_at
    FROM message_id_map_v26 x JOIN messages m ON m.id=x.server_id;
  `);
  seedSwimlaneOrder(db);
  if (db.prepare("SELECT count(*) AS n FROM swimlanes").get()?.n !== paths.size)
    throw new Error("Unverified session file");
  for (const [source, target] of Object.entries({
    pi_sessions: "swimlanes",
    sessions_v26: "sessions",
    messages_v26: "messages",
    message_id_map_v26: "message_id_map",
  })) {
    if (
      db
        .prepare(
          `SELECT 1 WHERE (SELECT count(*) FROM ${source}) != (SELECT count(*) FROM ${target})`,
        )
        .get()
    )
      throw new Error(`Row count changed: ${source}`);
  }
  db.exec(`DROP TABLE message_id_map_v26; DROP TABLE messages_v26; DROP TABLE sessions_v26;
    DROP TABLE pi_sessions; DROP TABLE streams;
    ${BLACKBOARD_SCHEMA_SQL}
    INSERT INTO schema_migrations(version) VALUES (${BLACKBOARD_SCHEMA_VERSION});`);
  checkDatabase(db);
}

export function cutoverBlackboard(
  db: DatabaseSync,
  controlSurfaceDir: string,
  webOrigins: Set<string>,
  apply: boolean,
  recordedDir = controlSurfaceDir,
) {
  db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
  let files: ReturnType<typeof planSwimlaneFiles> | undefined;
  let staged = false;
  try {
    assertSwimlaneCutoverReady(db);
    checkDatabase(db);
    files = planSwimlaneFiles(db, controlSurfaceDir, recordedDir);
    const rewrittenFields = rewriteStoredLinks(db, webOrigins);
    rebuild(db, files.paths);
    if (apply) {
      staged = true;
      files.stage();
      db.exec("COMMIT");
    } else db.exec("ROLLBACK");
    return {
      applied: apply,
      swimlanes: files.paths.size,
      rewrittenFields,
      transcriptChanges: files.changes.length,
      unowned: files.unowned,
      danglingExternalLineage: files.danglingExternalLineage,
    };
  } catch (error) {
    if (db.isTransaction) {
      db.exec("ROLLBACK");
      if (staged) files?.rollback();
    }
    throw error;
  } finally {
    if (staged && version(db) === BLACKBOARD_SCHEMA_VERSION) files?.finalize();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      database: { type: "string" },
      "control-surface": { type: "string" },
      "recorded-root": { type: "string" },
      origin: { type: "string", multiple: true },
      apply: { type: "boolean" },
    },
  });
  const database = values.database;
  const dir = values["control-surface"];
  if (
    !database ||
    !dir ||
    !values.origin?.length ||
    !existsSync(database) ||
    !statSync(database).isFile() ||
    !statSync(dir).isDirectory()
  ) {
    throw new Error(
      "Usage: node src/blackboard/migrate.ts --database <existing-v26.db> --control-surface <directory> --origin <web-origin> [--recorded-root <original-control-surface>] [--apply]",
    );
  }
  const origins = new Set(
    values.origin.map((raw) => {
      const url = new URL(raw);
      if (!["http:", "https:"].includes(url.protocol) || url.origin !== raw)
        throw new Error(`Expected a web origin without path: ${raw}`);
      return url.origin;
    }),
  );
  const db = new DatabaseSync(path.resolve(database));
  try {
    process.stdout.write(
      `${JSON.stringify(cutoverBlackboard(db, path.resolve(dir), origins, Boolean(values.apply), values["recorded-root"]))}\n`,
    );
  } finally {
    db.close();
  }
}
