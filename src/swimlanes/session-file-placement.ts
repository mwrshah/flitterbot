import fs from "node:fs";
import path from "node:path";
import type { BlackboardDatabase } from "../blackboard/db.ts";
import { setSwimlaneFile } from "../blackboard/swimlanes.ts";
import { readPiSessionHeaderId } from "./session-file.ts";

export type SessionFilePlacement = "active" | "archived";

export type SessionFileRecord = {
  swimlaneId: string;
  sessionFile: string | null;
};

type SessionFilePlacementStatus = "already-placed" | "moved" | "recovered";

type SessionFilePlacementResult = {
  swimlaneId: string;
  previousSessionFile: string | null;
  sessionFile: string | null;
  status: SessionFilePlacementStatus;
};

type SessionFileReconciliationResult = {
  swimlaneId: string;
  placement: SessionFilePlacement;
  file: SessionFilePlacementResult;
};

type SwimlaneFileRow = {
  id: string;
  status: "active" | "waiting_for_user" | "waiting_for_sessions" | "crashed" | "closed";
  pinned: number | boolean;
  session_file: string | null;
};

type ManagedSessionPaths = {
  active: string;
  archived: string;
};

export type SessionFileTopology =
  | { kind: "unmaterialized"; physicalPath: null; paths: null }
  | { kind: "missing"; physicalPath: null; paths: ManagedSessionPaths }
  | {
      kind: "active-only" | "archived-only" | "same-inode";
      physicalPath: string;
      paths: ManagedSessionPaths;
    };

function resolveManagedDirectories(
  sessionsDir: string,
  archivedSessionsDir: string,
): ManagedSessionPaths {
  const active = path.resolve(sessionsDir);
  const archived = path.resolve(archivedSessionsDir);
  if (active === archived || path.dirname(active) !== path.dirname(archived)) {
    throw new Error(`Session file directories must be distinct siblings: ${active}, ${archived}`);
  }
  return { active, archived };
}

function resolveSessionPaths(
  record: SessionFileRecord,
  managedDirectories: ManagedSessionPaths,
): ManagedSessionPaths {
  const sessionFile = path.resolve(record.sessionFile!);
  const containingDirectory = path.dirname(sessionFile);
  if (
    containingDirectory !== managedDirectories.active &&
    containingDirectory !== managedDirectories.archived
  ) {
    throw new Error(
      `Refusing to relocate unmanaged session file for Pi session ${record.swimlaneId}: ${record.sessionFile}`,
    );
  }

  const basename = path.basename(sessionFile);
  return {
    active: path.join(managedDirectories.active, basename),
    archived: path.join(managedDirectories.archived, basename),
  };
}

function sessionFileExists(filePath: string, swimlaneId: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isFile()) return true;
    throw new Error(
      `Managed session path is not a regular file for Pi session ${swimlaneId}: ${filePath}`,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function classifySessionFileTopology(
  record: SessionFileRecord,
  sessionsDir: string,
  archivedSessionsDir: string,
): SessionFileTopology {
  if (record.sessionFile === null) {
    return { kind: "unmaterialized", physicalPath: null, paths: null };
  }
  const managedDirectories = resolveManagedDirectories(sessionsDir, archivedSessionsDir);
  const paths = resolveSessionPaths(record, managedDirectories);
  const activeExists = sessionFileExists(paths.active, record.swimlaneId);
  const archivedExists = sessionFileExists(paths.archived, record.swimlaneId);
  if (!activeExists && !archivedExists) return { kind: "missing", physicalPath: null, paths };
  if (activeExists && archivedExists) {
    const activeStat = fs.lstatSync(paths.active);
    const archivedStat = fs.lstatSync(paths.archived);
    if (activeStat.dev !== archivedStat.dev || activeStat.ino !== archivedStat.ino) {
      throw new Error(
        `Refusing to overwrite conflicting session files for Pi session ${record.swimlaneId}: ${paths.active}, ${paths.archived}`,
      );
    }
    return { kind: "same-inode", physicalPath: path.resolve(record.sessionFile), paths };
  }
  return activeExists
    ? { kind: "active-only", physicalPath: paths.active, paths }
    : { kind: "archived-only", physicalPath: paths.archived, paths };
}

function updateSessionFile(
  blackboard: BlackboardDatabase,
  record: SessionFileRecord,
  sessionFile: string,
): void {
  setSwimlaneFile(blackboard, record.swimlaneId, sessionFile);
}

export function requireSessionFile(
  record: SessionFileRecord,
  sessionsDir: string,
  archivedSessionsDir: string,
) {
  if (record.sessionFile === null) {
    throw new Error(`Pi session ${record.swimlaneId} has no materialized session file`);
  }

  const topology = classifySessionFileTopology(record, sessionsDir, archivedSessionsDir);
  if (!topology.physicalPath) {
    throw new Error(
      `Session file is missing for swimlane ${record.swimlaneId}: ${record.sessionFile}`,
    );
  }
  const headerId = readPiSessionHeaderId(topology.physicalPath);
  if (headerId !== record.swimlaneId) {
    throw new Error(
      `Session file identity mismatch: expected ${record.swimlaneId}, found ${headerId}`,
    );
  }
  return topology;
}

function placeSessionFile(
  blackboard: BlackboardDatabase,
  record: SessionFileRecord,
  placement: SessionFilePlacement,
  sessionsDir: string,
  archivedSessionsDir: string,
): SessionFilePlacementResult {
  const topology = requireSessionFile(record, sessionsDir, archivedSessionsDir);
  const sessionPaths = topology.paths;
  const desiredPath = sessionPaths[placement];
  const otherPath = placement === "active" ? sessionPaths.archived : sessionPaths.active;
  const desiredExists =
    topology.kind === "same-inode" ||
    topology.kind === (placement === "active" ? "active-only" : "archived-only");
  if (topology.kind === "same-inode") {
    fs.unlinkSync(otherPath);
    updateSessionFile(blackboard, record, desiredPath);
    return {
      swimlaneId: record.swimlaneId,
      previousSessionFile: record.sessionFile,
      sessionFile: desiredPath,
      status: "recovered",
    };
  }

  if (desiredExists) {
    if (record.sessionFile !== desiredPath) updateSessionFile(blackboard, record, desiredPath);
    return {
      swimlaneId: record.swimlaneId,
      previousSessionFile: record.sessionFile,
      sessionFile: desiredPath,
      status: record.sessionFile === desiredPath ? "already-placed" : "recovered",
    };
  }

  try {
    fs.linkSync(otherPath, desiredPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(
        `Refusing to overwrite session file for Pi session ${record.swimlaneId}: ${desiredPath}`,
      );
    }
    throw error;
  }
  fs.unlinkSync(otherPath);
  updateSessionFile(blackboard, record, desiredPath);
  return {
    swimlaneId: record.swimlaneId,
    previousSessionFile: record.sessionFile,
    sessionFile: desiredPath,
    status: "moved",
  };
}

export function reconcileSessionFile(
  blackboard: BlackboardDatabase,
  swimlaneId: string,
  placement: SessionFilePlacement,
  sessionsDir: string,
  archivedSessionsDir: string,
): SessionFilePlacementResult {
  const row = blackboard.get<SwimlaneFileRow>(
    `SELECT id, status, pinned, session_file
     FROM swimlanes WHERE id = ?`,
    swimlaneId,
  );
  if (!row) throw new Error(`Cannot reconcile missing swimlane: ${swimlaneId}`);
  return placeSessionFile(
    blackboard,
    { swimlaneId, sessionFile: row.session_file },
    placement,
    sessionsDir,
    archivedSessionsDir,
  );
}

export function reconcileSwimlaneSessionFile(
  blackboard: BlackboardDatabase,
  swimlaneId: string,
  sessionsDir: string,
  archivedSessionsDir: string,
): SessionFileReconciliationResult {
  const swimlane = blackboard.get<SwimlaneFileRow>(
    `SELECT id, status, pinned, session_file
     FROM swimlanes WHERE id = ?`,
    swimlaneId,
  );
  if (!swimlane) {
    throw new Error(`Cannot reconcile session file for missing swimlane: ${swimlaneId}`);
  }

  const placement: SessionFilePlacement =
    swimlane.status !== "closed" || swimlane.pinned ? "active" : "archived";
  const file = placeSessionFile(
    blackboard,
    { swimlaneId, sessionFile: swimlane.session_file },
    placement,
    sessionsDir,
    archivedSessionsDir,
  );

  return { swimlaneId, placement, file };
}

export function reconcileAllSwimlaneSessionFiles(
  blackboard: BlackboardDatabase,
  sessionsDir: string,
  archivedSessionsDir: string,
): SessionFileReconciliationResult[] {
  const swimlanes = blackboard.all<{ id: string }>(
    "SELECT id FROM swimlanes ORDER BY created_at, id",
  );
  return swimlanes.map(({ id }) =>
    reconcileSwimlaneSessionFile(blackboard, id, sessionsDir, archivedSessionsDir),
  );
}
