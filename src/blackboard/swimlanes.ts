import { generateKeyBetween, generateNKeysBetween } from "fractional-indexing";
import type { SwimlaneRow, SwimlaneStatus, SwimlaneType } from "../contracts/index.ts";
import type { BlackboardDatabase } from "./db.ts";
import { reassignDefaultSessions } from "./query-sessions.ts";

const RECENTLY_CLOSED_HOURS = 7 * 24;

export class SwimlaneOrderConflict extends Error {
  readonly status = 409;
}

export type InsertSwimlaneInput = {
  id: string;
  name: string;
  type: SwimlaneType;
  status?: SwimlaneStatus;
  userId?: string | null;
  pinned?: boolean;
  fixedOrder?: boolean;
  createdAt: string;
  closedAt?: string | null;
  closeReason?: string | null;
  sessionFile?: string | null;
  cwd: string;
  repoPath?: string | null;
  worktreePath?: string | null;
  baseBranch?: string | null;
  runtimeInstanceId?: string | null;
  pid?: number | null;
  agentDir?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
  thinkingLevel?: string | null;
  lastPromptAt?: string | null;
  lastEventAt: string;
  lastDatetimeReportedAt?: string | null;
};

export type UpsertSwimlaneRuntimeInput = Omit<
  InsertSwimlaneInput,
  "name" | "type" | "userId" | "pinned" | "fixedOrder" | "repoPath" | "worktreePath" | "baseBranch"
>;

function transact<T>(db: BlackboardDatabase, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE;");
  try {
    const result = operation();
    db.exec("COMMIT;");
    return result;
  } catch (error) {
    db.exec("ROLLBACK;");
    throw error;
  }
}

function requireSwimlane(db: BlackboardDatabase, id: string): SwimlaneRow {
  const swimlane = getSwimlaneById(db, id);
  if (!swimlane) throw new SwimlaneOrderConflict(`Swimlane ${id} does not exist`);
  return swimlane;
}

const NEWEST_FIRST = "CASE WHEN status = 'closed' THEN closed_at ELSE created_at END DESC, id";
const GROUP_ORDER = `sort_order IS NULL, sort_order COLLATE BINARY, ${NEWEST_FIRST}`;
const LIST_ORDER = `(type = 'default' AND sort_order IS NULL) DESC, pinned DESC, user_id, ${GROUP_ORDER}`;
const VISIBLE = `(status != 'closed' OR (type != 'default' AND
  (pinned = 1 OR datetime(closed_at) >= datetime('now', '-${RECENTLY_CLOSED_HOURS} hours'))))`;
const SAME_GROUP = `user_id IS ? AND pinned = ? AND (status = 'closed') = ? AND ${VISIBLE}`;

const GROUP_ROWS = `SELECT * FROM swimlanes WHERE ${SAME_GROUP}
  AND (type != 'default' OR sort_order IS NOT NULL) ORDER BY ${GROUP_ORDER}`;
const OPEN_DEFAULT =
  "type = 'default' AND status != 'closed' AND coalesce(user_id, '') = coalesce(?, '')";

function topRank(
  db: BlackboardDatabase,
  userId: string | null,
  pinned: boolean,
  status: SwimlaneStatus,
): string {
  const first = db.get<{ sort_order: string }>(
    `SELECT sort_order FROM swimlanes WHERE ${SAME_GROUP} AND sort_order IS NOT NULL
     ORDER BY sort_order COLLATE BINARY LIMIT 1`,
    userId,
    Number(pinned),
    Number(status === "closed"),
  );
  return generateKeyBetween(null, first?.sort_order);
}

export function seedSwimlaneOrder(
  db: Pick<BlackboardDatabase, "prepare">,
  primaryDefaultId?: string | null,
): void {
  const rows = db
    .prepare(
      `SELECT id, user_id, pinned, status = 'closed' AS closed FROM swimlanes
     WHERE ${VISIBLE} AND (type != 'default' OR (? IS NOT NULL AND id != ?))
     ORDER BY user_id, pinned, closed, ${NEWEST_FIRST}`,
    )
    .all(primaryDefaultId ?? null, primaryDefaultId ?? null);
  const update = db.prepare("UPDATE swimlanes SET sort_order = ? WHERE id = ?");
  let rank: string | null = null;
  for (const [index, row] of rows.entries()) {
    const previous = rows[index - 1];
    if (
      !previous ||
      previous.user_id !== row.user_id ||
      previous.pinned !== row.pinned ||
      previous.closed !== row.closed
    ) {
      rank = null;
    }
    rank = generateKeyBetween(rank, null);
    update.run(rank, row.id!);
  }
}

export function getSwimlaneById(db: BlackboardDatabase, id: string): SwimlaneRow | null {
  return db.get<SwimlaneRow>("SELECT * FROM swimlanes WHERE id = ?", id) ?? null;
}

export function getSwimlaneByName(db: BlackboardDatabase, name: string): SwimlaneRow | null {
  return (
    db.get<SwimlaneRow>(
      "SELECT * FROM swimlanes WHERE name = ? COLLATE NOCASE ORDER BY status = 'closed', created_at DESC, id DESC LIMIT 1",
      name,
    ) ?? null
  );
}

export function listSwimlanes(db: BlackboardDatabase): SwimlaneRow[] {
  return db.all<SwimlaneRow>(
    `SELECT * FROM swimlanes
     ORDER BY status = 'closed', ${LIST_ORDER}`,
  );
}

export function listOpenSwimlanes(db: BlackboardDatabase, userId?: string | null): SwimlaneRow[] {
  if (userId !== undefined) {
    return db.all<SwimlaneRow>(
      `SELECT * FROM swimlanes WHERE status != 'closed' AND user_id IS ?
       ORDER BY ${LIST_ORDER}`,
      userId,
    );
  }
  return db.all<SwimlaneRow>(
    `SELECT * FROM swimlanes WHERE status != 'closed'
     ORDER BY ${LIST_ORDER}`,
  );
}

export function listOpenOrchestratorSwimlanes(
  db: BlackboardDatabase,
  userId?: string | null,
): SwimlaneRow[] {
  if (userId !== undefined) {
    return db.all<SwimlaneRow>(
      `SELECT * FROM swimlanes
       WHERE status != 'closed' AND type = 'orchestrator' AND user_id IS ?
       ORDER BY ${LIST_ORDER}`,
      userId,
    );
  }
  return db.all<SwimlaneRow>(
    `SELECT * FROM swimlanes WHERE status != 'closed' AND type = 'orchestrator'
     ORDER BY ${LIST_ORDER}`,
  );
}

export function listRecentlyClosedSwimlanes(
  db: BlackboardDatabase,
  hours = RECENTLY_CLOSED_HOURS,
): SwimlaneRow[] {
  return db.all<SwimlaneRow>(
    `SELECT * FROM swimlanes
     WHERE status = 'closed' AND type != 'default'
       AND (pinned = 1 OR datetime(closed_at) >= datetime('now', '-' || ? || ' hours'))
     ORDER BY ${LIST_ORDER}`,
    hours,
  );
}

export function getDefaultSwimlane(
  db: BlackboardDatabase,
  userId?: string | null,
): SwimlaneRow | null {
  if (userId !== undefined) {
    return db.get<SwimlaneRow>(`SELECT * FROM swimlanes WHERE ${OPEN_DEFAULT}`, userId) ?? null;
  }
  return (
    db.get<SwimlaneRow>(
      `SELECT * FROM swimlanes WHERE type = 'default' AND status != 'closed'
       ORDER BY sort_order IS NULL DESC, created_at DESC, id DESC LIMIT 1`,
    ) ?? null
  );
}

export function getLatestDefaultSwimlane(
  db: BlackboardDatabase,
  userId: string | null,
): SwimlaneRow | null {
  return (
    db.get<SwimlaneRow>(
      `SELECT * FROM swimlanes WHERE type = 'default' AND coalesce(user_id, '') = coalesce(?, '')
       ORDER BY status = 'closed', created_at DESC, id DESC LIMIT 1`,
      userId,
    ) ?? null
  );
}

export function getLatestSwimlaneCreatedAt(
  db: BlackboardDatabase,
  userId?: string | null,
): string | undefined {
  const row =
    userId === undefined
      ? db.get<{ created_at: string }>(
          "SELECT datetime(created_at) AS created_at FROM swimlanes WHERE type = 'orchestrator' ORDER BY created_at DESC, id DESC LIMIT 1",
        )
      : db.get<{ created_at: string }>(
          `SELECT datetime(created_at) AS created_at FROM swimlanes
           WHERE type = 'orchestrator' AND user_id IS ?
           ORDER BY created_at DESC, id DESC LIMIT 1`,
          userId,
        );
  return row?.created_at;
}

export function nextSwimlaneName(name: string): string {
  const numbered = /^([1-9]\d*)(\D.*)$/.exec(name);
  return numbered && BigInt(numbered[1]!) >= 2n
    ? `${BigInt(numbered[1]!) + 1n}${numbered[2]}`
    : `2${name}`;
}

function availableName(db: BlackboardDatabase, requested: string, excludeId?: string): string {
  let candidate = requested;
  let collision = getSwimlaneByName(db, candidate);
  while (collision && collision.id !== excludeId) {
    candidate = nextSwimlaneName(candidate);
    collision = getSwimlaneByName(db, candidate);
  }
  return candidate;
}

function insertRow(db: BlackboardDatabase, input: InsertSwimlaneInput): SwimlaneRow {
  const status = input.status ?? "waiting_for_user";
  db.prepare(
    `INSERT INTO swimlanes (
       id, name, type, status, user_id, pinned, sort_order, created_at, closed_at, close_reason,
       session_file, cwd, repo_path, worktree_path, base_branch, runtime_instance_id, pid,
       agent_dir, model_provider, model_id, thinking_level, last_prompt_at, last_event_at,
       last_datetime_reported_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.id,
    availableName(db, input.name),
    input.type,
    status,
    input.userId ?? null,
    input.pinned ? 1 : 0,
    input.fixedOrder || (input.type === "default" && status === "closed")
      ? null
      : topRank(db, input.userId ?? null, Boolean(input.pinned), status),
    input.createdAt,
    input.closedAt ?? null,
    input.closeReason ?? null,
    input.sessionFile ?? null,
    input.cwd,
    input.repoPath ?? null,
    input.worktreePath ?? null,
    input.baseBranch ?? null,
    input.runtimeInstanceId ?? null,
    input.pid ?? null,
    input.agentDir ?? null,
    input.modelProvider ?? null,
    input.modelId ?? null,
    input.thinkingLevel ?? null,
    input.lastPromptAt ?? null,
    input.lastEventAt,
    input.lastDatetimeReportedAt ?? null,
  );
  return requireSwimlane(db, input.id);
}

export function insertSwimlane(db: BlackboardDatabase, input: InsertSwimlaneInput): SwimlaneRow {
  return transact(db, () => insertRow(db, input));
}

export function upsertSwimlaneRuntime(
  db: BlackboardDatabase,
  input: UpsertSwimlaneRuntimeInput,
): SwimlaneRow {
  const result = db
    .prepare(
      `UPDATE swimlanes SET
       status = ?, runtime_instance_id = COALESCE(?, runtime_instance_id), pid = COALESCE(?, pid),
       session_file = COALESCE(?, session_file), cwd = ?, agent_dir = COALESCE(?, agent_dir),
       model_provider = COALESCE(?, model_provider), model_id = COALESCE(?, model_id),
       thinking_level = COALESCE(?, thinking_level),
       last_prompt_at = COALESCE(?, last_prompt_at), last_event_at = MAX(last_event_at, ?),
       last_datetime_reported_at = COALESCE(last_datetime_reported_at, ?)
     WHERE id = ? AND (status = 'closed') = ?`,
    )
    .run(
      input.status ?? "active",
      input.runtimeInstanceId ?? null,
      input.pid ?? null,
      input.sessionFile ?? null,
      input.cwd,
      input.agentDir ?? null,
      input.modelProvider ?? null,
      input.modelId ?? null,
      input.thinkingLevel ?? null,
      input.lastPromptAt ?? null,
      input.lastEventAt,
      input.lastDatetimeReportedAt ?? null,
      input.id,
      Number(input.status === "closed"),
    );
  if (result.changes !== 1) throw new Error(`Cannot update missing or stale swimlane ${input.id}`);
  return requireSwimlane(db, input.id);
}

export function setSwimlaneName(
  db: BlackboardDatabase,
  id: string,
  name: string,
): SwimlaneRow | null {
  return transact(db, () => {
    db.prepare("UPDATE swimlanes SET name = ? WHERE id = ?").run(availableName(db, name, id), id);
    return getSwimlaneById(db, id);
  });
}

export function setSwimlaneRepo(
  db: BlackboardDatabase,
  id: string,
  repoPath: string | null,
  worktreePath?: string | null,
  baseBranch?: string | null,
): SwimlaneRow | null {
  if (worktreePath !== undefined && baseBranch !== undefined) {
    db.prepare(
      "UPDATE swimlanes SET repo_path = ?, worktree_path = ?, base_branch = ? WHERE id = ?",
    ).run(repoPath, worktreePath, baseBranch, id);
  } else if (worktreePath !== undefined) {
    db.prepare("UPDATE swimlanes SET repo_path = ?, worktree_path = ? WHERE id = ?").run(
      repoPath,
      worktreePath,
      id,
    );
  } else if (baseBranch !== undefined) {
    db.prepare("UPDATE swimlanes SET repo_path = ?, base_branch = ? WHERE id = ?").run(
      repoPath,
      baseBranch,
      id,
    );
  } else {
    db.prepare("UPDATE swimlanes SET repo_path = ? WHERE id = ?").run(repoPath, id);
  }
  return getSwimlaneById(db, id);
}

export function setSwimlaneRepoPath(
  db: BlackboardDatabase,
  id: string,
  repoPath: string | null,
): SwimlaneRow | null {
  db.prepare("UPDATE swimlanes SET repo_path = ? WHERE id = ?").run(repoPath, id);
  return getSwimlaneById(db, id);
}

export function setSwimlaneCwd(
  db: BlackboardDatabase,
  id: string,
  cwd: string,
): SwimlaneRow | null {
  db.prepare("UPDATE swimlanes SET cwd = ? WHERE id = ?").run(cwd, id);
  return getSwimlaneById(db, id);
}

export function setSwimlaneModel(
  db: BlackboardDatabase,
  id: string,
  provider: string,
  modelId: string,
  thinkingLevel: string,
  timestamp = new Date().toISOString(),
): SwimlaneRow | null {
  db.prepare(
    `UPDATE swimlanes SET model_provider = ?, model_id = ?, thinking_level = ?,
       last_event_at = MAX(last_event_at, ?) WHERE id = ?`,
  ).run(provider, modelId, thinkingLevel, timestamp, id);
  return getSwimlaneById(db, id);
}

export function setSwimlaneFile(
  db: BlackboardDatabase,
  id: string,
  sessionFile: string,
): SwimlaneRow {
  const result = db
    .prepare("UPDATE swimlanes SET session_file = ? WHERE id = ?")
    .run(sessionFile, id);
  if (result.changes !== 1) throw new Error(`Swimlane disappeared while updating its file: ${id}`);
  return requireSwimlane(db, id);
}

export function touchSwimlanePrompt(db: BlackboardDatabase, id: string, timestamp: string): void {
  db.prepare(
    `UPDATE swimlanes SET last_prompt_at = ?, last_event_at = MAX(last_event_at, ?)
     WHERE id = ? AND status != 'closed'`,
  ).run(timestamp, timestamp, id);
}

export function touchSwimlaneEvent(
  db: BlackboardDatabase,
  id: string,
  timestamp: string,
  status: Extract<
    SwimlaneStatus,
    "active" | "waiting_for_user" | "waiting_for_sessions"
  > = "active",
): void {
  db.prepare(
    `UPDATE swimlanes SET last_event_at = MAX(last_event_at, ?), status = ?
     WHERE id = ? AND status != 'closed'`,
  ).run(timestamp, status, id);
}

export function touchSwimlaneDatetime(db: BlackboardDatabase, id: string, timestamp: string): void {
  db.prepare("UPDATE swimlanes SET last_datetime_reported_at = ? WHERE id = ?").run(timestamp, id);
}

export function setSwimlaneStatus(
  db: BlackboardDatabase,
  id: string,
  status: SwimlaneStatus,
): SwimlaneRow | null {
  db.prepare("UPDATE swimlanes SET status = ? WHERE id = ? AND (status = 'closed') = ?").run(
    status,
    id,
    Number(status === "closed"),
  );
  return getSwimlaneById(db, id);
}

export function closeSwimlaneRows(
  db: BlackboardDatabase,
  id: string,
  closedAt: string,
  reason = "swimlane_closed",
): SwimlaneRow {
  return transact(db, () => {
    const previous = requireSwimlane(db, id);
    db.prepare(
      `UPDATE swimlanes SET status = 'closed', closed_at = ?, close_reason = ?, sort_order = ?,
       runtime_instance_id = NULL, pid = NULL, last_event_at = MAX(last_event_at, ?)
       WHERE id = ?`,
    ).run(
      closedAt,
      reason,
      previous.type === "default"
        ? null
        : topRank(db, previous.user_id, Boolean(previous.pinned), "closed"),
      closedAt,
      id,
    );
    return requireSwimlane(db, id);
  });
}

export function reopenSwimlaneRows(
  db: BlackboardDatabase,
  id: string,
  reopenedAt: string,
): SwimlaneRow {
  return transact(db, () => {
    const previous = requireSwimlane(db, id);
    db.prepare(
      `UPDATE swimlanes SET status = 'waiting_for_user', closed_at = NULL, close_reason = NULL, sort_order = ?,
       last_event_at = MAX(last_event_at, ?) WHERE id = ?`,
    ).run(
      previous.status === "closed"
        ? topRank(db, previous.user_id, Boolean(previous.pinned), "waiting_for_user")
        : previous.sort_order,
      reopenedAt,
      id,
    );
    return requireSwimlane(db, id);
  });
}

export function setSwimlanePinned(
  db: BlackboardDatabase,
  id: string,
  pinned: boolean,
): SwimlaneRow {
  return transact(db, () => {
    const previous = requireSwimlane(db, id);
    if (Boolean(previous.pinned) === pinned) return previous;
    if (previous.type === "default" && previous.sort_order === null) {
      throw new SwimlaneOrderConflict("A fixed default cannot be pinned");
    }
    const expired =
      previous.status === "closed" &&
      !pinned &&
      (!previous.closed_at ||
        Date.parse(previous.closed_at) < Date.now() - RECENTLY_CLOSED_HOURS * 3600000);
    const rank = expired ? null : topRank(db, previous.user_id, pinned, previous.status);
    db.prepare("UPDATE swimlanes SET pinned = ?, sort_order = ? WHERE id = ?").run(
      Number(pinned),
      rank,
      id,
    );
    return requireSwimlane(db, id);
  });
}

export function moveSwimlane(
  db: BlackboardDatabase,
  id: string,
  beforeId: string | null,
): SwimlaneRow[] {
  return transact(db, () => {
    const source = requireSwimlane(db, id);
    const rows = db.all<SwimlaneRow>(
      GROUP_ROWS,
      source.user_id,
      Number(source.pinned),
      Number(source.status === "closed"),
    );
    const from = rows.findIndex((row) => row.id === id);
    if (from < 0) throw new SwimlaneOrderConflict(`Swimlane ${id} is not sortable`);
    rows.splice(from, 1);
    const to = beforeId === null ? rows.length : rows.findIndex((row) => row.id === beforeId);
    if (to < 0) throw new SwimlaneOrderConflict(`Invalid ordering anchor ${beforeId} for ${id}`);
    const rank =
      rows.at(-1)?.sort_order === null
        ? null
        : generateKeyBetween(rows[to - 1]?.sort_order, rows[to]?.sort_order);
    rows.splice(to, 0, source);
    if (rank === null || rank.length > 64) {
      compactRows(db, rows);
    } else if (from !== to || source.sort_order === null) {
      db.prepare("UPDATE swimlanes SET sort_order = ? WHERE id = ?").run(rank, id);
      source.sort_order = rank;
    }
    return rows;
  });
}

function compactRows(db: BlackboardDatabase, rows: SwimlaneRow[]): void {
  const ranks = generateNKeysBetween(null, null, rows.length);
  const update = db.prepare("UPDATE swimlanes SET sort_order = ? WHERE id = ?");
  rows.forEach((row, index) => {
    const rank = ranks[index]!;
    if (row.sort_order !== rank) update.run(rank, row.id);
    row.sort_order = rank;
  });
}

export function replaceDefaultSwimlane(
  db: BlackboardDatabase,
  input: InsertSwimlaneInput & { type: "default"; userId: string | null },
  end: { closedAt: string; closeReason: string },
): { swimlane: SwimlaneRow; previous: SwimlaneRow[] } {
  return transact(db, () => {
    if (input.status === "closed") throw new Error("Replacement default must be open");
    const previous = db.all<SwimlaneRow>(
      `SELECT * FROM swimlanes WHERE ${OPEN_DEFAULT}`,
      input.userId,
    );
    db.prepare(
      `UPDATE swimlanes SET status = 'closed', closed_at = ?, close_reason = ?, sort_order = NULL,
       runtime_instance_id = NULL, pid = NULL, last_event_at = MAX(last_event_at, ?)
       WHERE ${OPEN_DEFAULT}`,
    ).run(end.closedAt, end.closeReason, end.closedAt, input.userId);
    const swimlane = insertRow(db, { ...input, fixedOrder: true });
    for (const row of previous) reassignDefaultSessions(db, row.id, swimlane.id);
    return { swimlane, previous };
  });
}

export function deleteClosedSwimlanes(db: BlackboardDatabase): number {
  return Number(db.prepare("DELETE FROM swimlanes WHERE status = 'closed'").run().changes);
}
