import { constants as sqlite } from "node:sqlite";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BlackboardDatabase } from "./db.ts";

const READ_ACTIONS = new Set([sqlite.SQLITE_SELECT, sqlite.SQLITE_READ, sqlite.SQLITE_RECURSIVE]);
const READ_PRAGMAS = new Set([
  "application_id",
  "collation_list",
  "compile_options",
  "data_version",
  "database_list",
  "encoding",
  "foreign_keys",
  "freelist_count",
  "function_list",
  "journal_mode",
  "module_list",
  "page_count",
  "page_size",
  "pragma_list",
  "query_only",
  "schema_version",
  "table_list",
  "user_version",
]);
const ARGUMENT_READ_PRAGMAS = new Set([
  "foreign_key_check",
  "foreign_key_list",
  "index_info",
  "index_list",
  "index_xinfo",
  "integrity_check",
  "quick_check",
  "table_info",
  "table_list",
  "table_xinfo",
]);

const MODES: Record<string, string> = {
  active_sessions: `
    SELECT s.session_id, s.tmux_session, s.project, s.status, s.started_at,
           s.last_event_at, s.task_description, w.name AS swimlane_name
    FROM sessions s LEFT JOIN swimlanes w ON s.swimlane_id = w.id
    WHERE s.status IN ('working', 'idle')
    ORDER BY s.last_event_at DESC`,
  open_swimlanes: `
    SELECT id, name, type, status, repo_path, worktree_path, base_branch, pinned, sort_order, created_at
    FROM swimlanes WHERE status != 'closed'
    ORDER BY pinned DESC, sort_order, created_at, id`,
  session_summary: `
    SELECT s.session_id, s.project, s.status, s.model, s.agent_managed,
           s.started_at, s.ended_at, s.task_description, w.name AS swimlane_name,
           w.type AS swimlane_type, w.status AS swimlane_status
    FROM sessions s LEFT JOIN swimlanes w ON s.swimlane_id = w.id
    ORDER BY s.started_at DESC LIMIT 20`,
  schema: `
    SELECT m.name AS table_name, p.cid, p.name AS column_name,
           p.type, p.'notnull' AS not_null, p.dflt_value, p.pk
    FROM sqlite_master m JOIN pragma_table_info(m.name) p
    WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'
    ORDER BY m.name, p.cid`,
};

const SCHEMA_DESCRIPTION = `Run one read-only SQLite statement against the Flitterbot blackboard.

swimlanes
  id TEXT PK (also the Pi SDK/JSONL identity), name TEXT, type TEXT ('default'|'orchestrator'),
  status TEXT ('active'|'waiting_for_user'|'waiting_for_sessions'|'crashed'|'closed'),
  user_id TEXT, pinned BOOLEAN, sort_order TEXT, created_at DATETIME, closed_at DATETIME,
  close_reason TEXT, session_file TEXT, cwd TEXT, repo_path TEXT, worktree_path TEXT,
  base_branch TEXT, runtime_instance_id TEXT, pid INTEGER, agent_dir TEXT,
  model_provider TEXT, model_id TEXT, thinking_level TEXT, last_prompt_at DATETIME,
  last_event_at DATETIME, last_datetime_reported_at DATETIME

sessions
  session_id TEXT PK, tmux_session TEXT, cwd TEXT, project TEXT, project_label TEXT,
  model TEXT, permission_mode TEXT, source TEXT, status TEXT, transcript_path TEXT,
  task_description TEXT, todoist_task_id TEXT, agent_managed BOOLEAN, session_end_reason TEXT,
  swimlane_id TEXT FK→swimlanes.id, started_at DATETIME, ended_at DATETIME,
  last_event_at DATETIME, last_tool_started_at DATETIME

messages
  id TEXT PK, source TEXT, direction TEXT, content TEXT, sender TEXT,
  swimlane_id TEXT FK→swimlanes.id, metadata TEXT, created_at DATETIME

message_id_map
  server_id TEXT PK, agent_id TEXT, swimlane_id TEXT FK→swimlanes.id, created_at DATETIME

Other tables: whatsapp_messages, pending_actions, health_flags, user_config, schema_migrations.
Sessions use session_id/started_at; top-level conversations use swimlanes.id/created_at.

Parameters: sql, or mode (${Object.keys(MODES).join(", ")}).`;

function authorizeRead(action: number, arg1: string | null, arg2: string | null): number {
  if (READ_ACTIONS.has(action)) return sqlite.SQLITE_OK;
  if (action === sqlite.SQLITE_FUNCTION && arg2?.toLowerCase() !== "load_extension") {
    return sqlite.SQLITE_OK;
  }
  if (action === sqlite.SQLITE_PRAGMA) {
    const pragma = arg1?.toLowerCase() ?? "";
    if ((arg2 === null && READ_PRAGMAS.has(pragma)) || ARGUMENT_READ_PRAGMAS.has(pragma)) {
      return sqlite.SQLITE_OK;
    }
  }
  return sqlite.SQLITE_DENY;
}

function executeQuery(
  db: BlackboardDatabase,
  sql: string | undefined,
  mode: string | undefined,
): Array<Record<string, unknown>> {
  const query = mode ? MODES[mode]?.trim() : String(sql ?? "").trim();
  if (!query) {
    if (mode)
      throw new Error(`Unknown mode "${mode}". Valid modes: ${Object.keys(MODES).join(", ")}`);
    throw new Error("Either sql or mode is required");
  }
  if (query.includes("\0")) throw new Error("NUL bytes are not allowed in SQL");
  db.sqlite.setAuthorizer(authorizeRead);
  try {
    const statement = db.prepare(query);
    const tail = query.slice(statement.sourceSQL.length);
    try {
      const trailingStatement = db.prepare(tail);
      void trailingStatement.sourceSQL;
      throw new Error("multiple SQL statements are not allowed");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_INVALID_STATE") throw error;
    }
    return statement.all() as Array<Record<string, unknown>>;
  } finally {
    db.sqlite.setAuthorizer(null);
  }
}

export type QueryBlackboardTool = ToolDefinition;

export function createQueryBlackboardTool(db: BlackboardDatabase): QueryBlackboardTool {
  return {
    name: "query_blackboard",
    label: "Query Blackboard",
    description: SCHEMA_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        sql: { type: "string", description: "One read-only SQLite statement" },
        mode: {
          type: "string",
          enum: Object.keys(MODES),
          description: "Optional pre-built query shortcut; when provided, sql is ignored",
        },
      },
      additionalProperties: false,
    },
    execute: async (_toolCallId: string, params: Record<string, unknown>) => {
      try {
        const rows = executeQuery(
          db,
          params.sql as string | undefined,
          params.mode as string | undefined,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(rows, null, 2) }],
          details: rows,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: "text", text: `Error: ${message}` }],
          details: { error: message },
        };
      }
    },
  };
}
