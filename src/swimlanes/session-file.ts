import fs from "node:fs";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";

export function readPiSessionHeaderId(sessionFile: string): string {
  const maxHeaderBytes = 1024 * 1024;
  const buffer = Buffer.allocUnsafe(maxHeaderBytes);
  const descriptor = fs.openSync(sessionFile, "r");
  let bytesRead: number;
  try {
    bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }
  const newline = buffer.subarray(0, bytesRead).indexOf(0x0a);
  if (newline === -1 && bytesRead === maxHeaderBytes) {
    throw new Error(`Session file header exceeds ${maxHeaderBytes} bytes: ${sessionFile}`);
  }
  const firstLine = buffer.subarray(0, newline === -1 ? bytesRead : newline).toString("utf8");
  if (!firstLine.trim()) throw new Error(`Session file has no header: ${sessionFile}`);
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(firstLine) as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `Session file has an invalid JSON header: ${sessionFile}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (header.type !== "session" || typeof header.id !== "string" || !header.id) {
    throw new Error(`Session file header is not a valid Pi session: ${sessionFile}`);
  }
  return header.id;
}

function validateSwimlaneResumeFile(
  sessionFile: string,
  sessionsDir: string,
  expectedPiSessionId: string,
): void {
  const resolvedFile = path.resolve(sessionFile);
  if (path.dirname(resolvedFile) !== path.resolve(sessionsDir)) {
    throw new Error(`Swimlane session file must be restored before activation: ${sessionFile}`);
  }
  if (!fs.lstatSync(resolvedFile, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Swimlane session file does not exist: ${sessionFile}`);
  }
  const headerPiSessionId = readPiSessionHeaderId(resolvedFile);
  if (headerPiSessionId !== expectedPiSessionId) {
    throw new Error(
      `Swimlane session file identity mismatch: expected ${expectedPiSessionId}, found ${headerPiSessionId}`,
    );
  }
}

export function openPiSession(file: string, dir: string, id: string): SessionManager {
  validateSwimlaneResumeFile(file, dir, id);
  const manager = SessionManager.open(file, dir);
  if (manager.getSessionId() !== id) throw new Error(`Pi session identity mismatch: ${id}`);
  return manager;
}

export type ForkSource = { file: string; id: string; entryId?: string };

function stageBranch(source: ForkSource, dir: string, staging: string): SessionManager {
  validateSwimlaneResumeFile(source.file, dir, source.id);
  const manager = SessionManager.open(source.file, staging);
  if (manager.getSessionId() !== source.id) throw new Error("Source session identity mismatch");
  let leaf = manager.getLeafId();
  if (source.entryId) {
    const target = manager.getEntry(source.entryId);
    if (!target) throw new Error(`Session entry ${source.entryId} not found`);
    if (target.type !== "message" || target.message.role !== "user") {
      throw new Error(`Entry ${source.entryId} is not a user message`);
    }
    leaf = target.parentId;
  }
  if (!leaf) throw new Error("Nothing to fork before the target message");
  const file = manager.createBranchedSession(leaf);
  if (!file || !fs.existsSync(file)) {
    throw new Error("Nothing to fork: the selected branch has no completed turns yet");
  }
  if (manager.getSessionId() === source.id) throw new Error("Fork retained source session ID");
  fs.chmodSync(file, 0o600);
  return manager;
}

export function prepareNewPiSession(cwd: string, dir: string, fork?: ForkSource) {
  const staging = fs.mkdtempSync(path.join(dir, ".creating-"));
  let publishedPath: string | undefined;
  let original: fs.Stats | undefined;
  function ownsFile() {
    if (!publishedPath || !original) return false;
    const current = fs.lstatSync(publishedPath, { throwIfNoEntry: false });
    return current?.dev === original.dev && current.ino === original.ino;
  }
  function assertOwned() {
    if (!ownsFile()) throw new Error("Prepared Pi session file was replaced or removed");
  }
  function finish(committed: boolean) {
    try {
      if (!committed && publishedPath && ownsFile()) fs.unlinkSync(publishedPath);
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  try {
    const manager = fork ? stageBranch(fork, dir, staging) : SessionManager.create(cwd, staging);
    const file = manager.getSessionFile();
    const header = manager.getHeader();
    if (
      !file ||
      path.dirname(file) !== staging ||
      !header ||
      header.id !== manager.getSessionId()
    ) {
      throw new Error("Pi did not prepare a valid session file");
    }
    if (!fork) {
      fs.writeFileSync(file, `${JSON.stringify(header)}\n`, {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
    }
    original = fs.lstatSync(file);
    const destination = path.join(dir, path.basename(file));
    fs.linkSync(file, destination);
    publishedPath = destination;
    const sessionManager = openPiSession(destination, dir, header.id); // First prompt must append, not exclusively create.
    return { sessionManager, assertOwned, finish };
  } catch (error) {
    finish(false);
    throw error;
  }
}
