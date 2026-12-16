import { DatabaseSync } from "node:sqlite";
import { V26_DOCUMENT_COLUMNS } from "../contracts/blackboard.ts";

const RUNBOOK = "features/swimlanes/V26-CUTOVER-RUNBOOK.md";
const REQUIRED_COLUMNS = {
  schema_migrations: ["version"],
  streams: ["id", "type", "status", "stream_user"],
  pi_sessions: [
    "pi_session_id",
    "stream_id",
    "role",
    "session_user",
    "status",
    "started_at",
    "ended_at",
    "end_reason",
    "session_file",
  ],
  sessions: ["session_id", "stream_id", "pi_session_id"],
  messages: ["id", "stream_id", "pi_session_id"],
  message_id_map: ["server_id", "agent_id", "pi_session_id"],
  ...V26_DOCUMENT_COLUMNS,
};

type Issue = {
  code: string;
  table: keyof typeof REQUIRED_COLUMNS;
  id: string | null;
  detail: string;
};

type Stream = {
  id: string;
  type: string;
  status: string;
  stream_user: string | null;
};

type Reference = {
  id: string;
  stream_id: string | null;
  pi_session_id: string | null;
};

type PiSession = Omit<Reference, "id"> & {
  pi_session_id: string;
  role: string;
  session_user: string | null;
  status: string;
  started_at_epoch: number | null;
  ended_at: string | null;
  end_reason: string | null;
  session_file: string | null;
};

type ProtectedDefault = { owner: string | null; piSessionIds: string[] };

function quote(value: string | null): string {
  return JSON.stringify(value);
}

function requireV26(db: DatabaseSync): void {
  const tableExists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  const tableColumns = db.prepare("SELECT name FROM pragma_table_info(?)");
  for (const [table, required] of Object.entries(REQUIRED_COLUMNS)) {
    if (!tableExists.get(table)) {
      throw new Error(`Expected Flitterbot v26 schema. Missing table ${table}. See ${RUNBOOK}.`);
    }
    const present = new Set(tableColumns.all(table).map((column) => column.name));
    const missing = required.filter((column) => !present.has(column));
    if (missing.length > 0) {
      throw new Error(
        `Expected Flitterbot v26 schema. Missing ${table} columns ${missing.join(", ")}. See ${RUNBOOK}.`,
      );
    }
  }
  const version = db
    .prepare("SELECT MAX(version) AS version FROM schema_migrations")
    .get()?.version;
  if (version !== 26) {
    throw new Error(`Expected Flitterbot schema version 26, found ${version}. See ${RUNBOOK}.`);
  }
}

function isTerminal(pi: PiSession): boolean {
  return pi.status === "ended" || pi.status === "crashed";
}

function checkDefaults(
  piSessions: PiSession[],
  streams: Map<string, Stream>,
  issues: Issue[],
): ProtectedDefault[] {
  const byOwner = new Map<string | null, { open: PiSession[]; ended: PiSession[] }>();
  for (const pi of piSessions) {
    const stream = pi.stream_id === null ? undefined : streams.get(pi.stream_id);
    const openLinkedDefault = stream?.type === "defaultStream" && stream.status === "open";
    if (!openLinkedDefault && (pi.stream_id !== null || pi.role !== "default")) continue;

    const owner = stream?.stream_user ?? pi.session_user;
    const defaults = byOwner.get(owner) ?? { open: [], ended: [] };
    if (openLinkedDefault || !isTerminal(pi) || pi.ended_at === null) {
      defaults.open.push(pi);
    } else {
      defaults.ended.push(pi);
    }
    byOwner.set(owner, defaults);
  }

  const protectedDefaults: ProtectedDefault[] = [];
  for (const [owner, { open, ended }] of byOwner) {
    const latest = ended.reduce(
      (time, pi) => Math.max(time, pi.started_at_epoch ?? Number.NaN),
      -Infinity,
    );
    const lastStarted = Number.isNaN(latest)
      ? ended
      : ended.filter((pi) => pi.started_at_epoch === latest);
    const shutdown = lastStarted.filter((pi) => pi.end_reason === "shutdown");
    const cleanShutdown =
      Number.isFinite(latest) && lastStarted.length === 1 && shutdown[0]?.status === "ended";

    let candidates = open;
    if (open.length === 0) {
      candidates = cleanShutdown ? shutdown : ended;
    } else if (shutdown.length > 0 && open.every((pi) => pi.stream_id !== null)) {
      candidates = [...open, ...lastStarted];
    }
    const piSessionIds = candidates.map((pi) => pi.pi_session_id);
    protectedDefaults.push({ owner, piSessionIds });

    const inconsistent = open.some(
      (pi) => pi.stream_id === null && isTerminal(pi) !== (pi.ended_at !== null),
    );
    if (candidates.length > 1 || inconsistent || (open.length === 0 && !cleanShutdown)) {
      issues.push({
        code: "ambiguous-default",
        table: "pi_sessions",
        id: null,
        detail: `Cannot establish one current default for owner ${quote(owner)}. Protect Pi IDs ${piSessionIds.map(quote).join(", ")} and reconcile their ownership and lifecycle with the runtime inventory.`,
      });
    }
  }
  return protectedDefaults;
}

function readReport(db: DatabaseSync) {
  requireV26(db);
  const issues: Issue[] = [];
  const streamRows = db
    .prepare("SELECT id, type, status, stream_user FROM streams ORDER BY id")
    .all() as Stream[];
  const piSessions = db
    .prepare(
      `SELECT pi_session_id, stream_id, session_user, role, status,
              unixepoch(started_at, 'subsec') AS started_at_epoch, ended_at, end_reason, session_file
       FROM pi_sessions ORDER BY pi_session_id`,
    )
    .all() as PiSession[];
  const streams = new Map(streamRows.map((stream) => [stream.id, stream]));
  const piById = new Map(piSessions.map((pi) => [pi.pi_session_id, pi]));
  const parentsByStream = new Map<string, string[]>();

  function add(code: string, table: Issue["table"], id: Issue["id"], detail: string): void {
    issues.push({ code, table, id, detail });
  }

  for (const pi of piSessions) {
    if (!pi.pi_session_id?.trim()) {
      add("invalid-id", "pi_sessions", pi.pi_session_id, "Pi session requires a nonempty ID.");
    }
    if (pi.stream_id === null) continue;
    const stream = streams.get(pi.stream_id);
    if (!stream) {
      add(
        "unresolved-stream-id",
        "pi_sessions",
        pi.pi_session_id,
        `stream_id ${quote(pi.stream_id)} has no stream row.`,
      );
      continue;
    }
    const parents = parentsByStream.get(stream.id) ?? [];
    parents.push(pi.pi_session_id);
    parentsByStream.set(stream.id, parents);
    if (
      stream.stream_user !== null &&
      pi.session_user !== null &&
      stream.stream_user !== pi.session_user
    ) {
      add(
        "owner-mismatch",
        "pi_sessions",
        pi.pi_session_id,
        `Pi owner ${quote(pi.session_user)} disagrees with owner ${quote(stream.stream_user)} of stream ${quote(stream.id)}.`,
      );
    }
  }

  for (const stream of streamRows) {
    if (!stream.id?.trim()) {
      add("invalid-id", "streams", stream.id, "Stream requires a nonempty ID.");
    }
    const parents = parentsByStream.get(stream.id) ?? [];
    if (parents.length === 0) {
      add(
        "missing-pi-parent",
        "streams",
        stream.id,
        "Stream has no Pi parent. Recover the original Pi identity from verified records.",
      );
    } else if (parents.length > 1) {
      add(
        "multiple-pi-parents",
        "streams",
        stream.id,
        `Stream has Pi parents ${parents.map(quote).join(", ")}. Verify the authoritative identity and reconcile the competing records.`,
      );
    }
  }

  const protectedDefaults = checkDefaults(piSessions, streams, issues);
  const protectedIds = new Set(protectedDefaults.flatMap((row) => row.piSessionIds));
  const unbound = new Set<string>();
  for (const pi of piSessions) {
    if (pi.stream_id !== null || protectedIds.has(pi.pi_session_id)) continue;
    unbound.add(pi.pi_session_id);
    const retired = pi.role === "default" && isTerminal(pi) && pi.ended_at !== null;
    add(
      retired ? "retired-default-pi-session" : "unbound-pi-session",
      "pi_sessions",
      pi.pi_session_id,
      `Unlinked role=${quote(pi.role)}, owner=${quote(pi.session_user)}, status=${quote(pi.status)}, ended_at=${quote(pi.ended_at)}, end_reason=${quote(pi.end_reason)}, session_file=${quote(pi.session_file)}. Verify runtime state and exclusive dependencies before approving cleanup.`,
    );
  }

  function checkReferences(
    table: "sessions" | "messages" | "message_id_map",
    row: Reference,
  ): string | null {
    const stream = row.stream_id === null ? undefined : streams.get(row.stream_id);
    const pi = row.pi_session_id === null ? undefined : piById.get(row.pi_session_id);
    if (row.stream_id !== null && !stream) {
      add(
        "unresolved-stream-id",
        table,
        row.id,
        `stream_id ${quote(row.stream_id)} has no stream row.`,
      );
    }
    if (row.pi_session_id !== null && !pi) {
      add(
        "unresolved-pi-session-id",
        table,
        row.id,
        `pi_session_id ${quote(row.pi_session_id)} has no Pi row.`,
      );
    }
    if (stream && pi && pi.stream_id !== stream.id) {
      add(
        "contradictory-ids",
        table,
        row.id,
        `stream_id ${quote(stream.id)} disagrees with Pi ${quote(pi.pi_session_id)}, whose stream_id is ${quote(pi.stream_id)}.`,
      );
    }
    const parents = stream && parentsByStream.get(stream.id);
    if (stream && parents?.length !== 1) {
      add(
        "unresolved-stream-parent",
        table,
        row.id,
        `stream_id ${quote(stream.id)} has ${parents?.length ?? 0} Pi parents.`,
      );
    }
    if (pi && unbound.has(pi.pi_session_id)) {
      add(
        "reference-to-unbound-pi-session",
        table,
        row.id,
        `pi_session_id ${quote(pi.pi_session_id)} refers to an unbound Pi session under review.`,
      );
    }
    if (row.pi_session_id !== null) return pi?.pi_session_id ?? null;
    return parents?.length === 1 ? (parents[0] ?? null) : null;
  }

  for (const row of db
    .prepare("SELECT session_id AS id, stream_id, pi_session_id FROM sessions ORDER BY session_id")
    .iterate() as Iterable<Reference>) {
    checkReferences("sessions", row);
  }

  type MessageReference = Reference & { mapped: number };
  const mappedMessageParents = new Map<string, string | null>();
  for (const row of db
    .prepare(
      `SELECT m.id, m.stream_id, m.pi_session_id, x.server_id IS NOT NULL AS mapped
       FROM messages m LEFT JOIN message_id_map x ON x.server_id = m.id ORDER BY m.id`,
    )
    .iterate() as Iterable<MessageReference>) {
    const piId = checkReferences("messages", row);
    if (row.mapped) mappedMessageParents.set(row.id, piId);
  }

  for (const row of db
    .prepare(
      "SELECT server_id AS id, NULL AS stream_id, pi_session_id FROM message_id_map ORDER BY server_id",
    )
    .iterate() as Iterable<Reference>) {
    const piId = checkReferences("message_id_map", row);
    const messagePiId = mappedMessageParents.get(row.id);
    if (messagePiId === undefined) {
      add(
        "unresolved-message-id",
        "message_id_map",
        row.id,
        "server_id has no matching messages.id.",
      );
    } else if (piId !== null && messagePiId !== null && piId !== messagePiId) {
      add(
        "contradictory-ids",
        "message_id_map",
        row.id,
        `Mapping Pi ${quote(piId)} disagrees with Pi ${quote(messagePiId)} on the server message.`,
      );
    } else if (row.pi_session_id === null && messagePiId != null && unbound.has(messagePiId)) {
      add(
        "reference-to-unbound-pi-session",
        "message_id_map",
        row.id,
        `Server message refers to unbound Pi ${quote(messagePiId)}.`,
      );
    }
  }

  return { ready: issues.length === 0, protectedDefaults, issues };
}

export function reportSwimlaneCutover(db: DatabaseSync) {
  if (db.isTransaction) return readReport(db);
  db.exec("BEGIN");
  try {
    return readReport(db);
  } finally {
    db.exec("ROLLBACK");
  }
}

export function assertSwimlaneCutoverReady(db: DatabaseSync): void {
  const { issues } = reportSwimlaneCutover(db);
  if (issues.length === 0) return;

  const examples = issues
    .slice(0, 5)
    .map(({ code, table, id, detail }) => `- ${code} ${table} ${quote(id)}. ${detail}`);
  throw new Error(
    `Swimlane v26→v27 cutover blocked by ${issues.length} finding(s).\n${examples.join("\n")}\nRun the read-only reporter on a consistent v26 copy for the full report. See ${RUNBOOK}.`,
  );
}

if (import.meta.main) {
  const [path, ...extra] = process.argv.slice(2);
  if (!path || extra.length > 0 || path === ":memory:" || path.startsWith("-")) {
    process.stderr.write("Usage: node src/blackboard/swimlane-preflight.ts <v26-snapshot.db>\n");
    process.exitCode = 2;
  } else {
    try {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const report = reportSwimlaneCutover(db);
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        process.exitCode = report.ready ? 0 : 1;
      } finally {
        db.close();
      }
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
    }
  }
}
