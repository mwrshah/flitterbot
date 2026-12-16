import { exec as cpExec } from "node:child_process";
import type http from "node:http";
import { promisify } from "node:util";
import { getSwimlaneById } from "../blackboard/swimlanes.ts";
import type { ControlSurfaceRuntime } from "../runtime.ts";
import { relativizeProjectsPath } from "../swimlanes/projects-path.ts";
import {
  readWorktreeConfig,
  resolveBootstrapConfigSource,
  resolveMainRepoPath,
} from "../swimlanes/worktree-config.ts";
import { sendJson } from "./_shared.ts";

const execPromise = promisify(cpExec);

async function resolveWorktreeBranch(worktreePath: string): Promise<string | null> {
  try {
    const { stdout } = await execPromise("git rev-parse --abbrev-ref HEAD", {
      cwd: worktreePath,
      timeout: 5_000,
    });
    const branch = stdout.trim();
    if (!branch || branch === "HEAD") return null;
    return branch;
  } catch {
    return null;
  }
}

export async function handleBrowserSwimlaneRoute(
  runtime: ControlSurfaceRuntime,
  _request: http.IncomingMessage,
  response: http.ServerResponse,
  swimlaneId: string,
) {
  const swimlane = getSwimlaneById(runtime.blackboard, swimlaneId);
  if (!swimlane) {
    return sendJson(response, 404, { ok: false, error: "Swimlane not found" });
  }
  const cwdAbsolute = swimlane.cwd;
  const cwd = relativizeProjectsPath(cwdAbsolute, runtime.config.projectsDir);
  const branch = swimlane.worktree_path
    ? await resolveWorktreeBranch(swimlane.worktree_path)
    : null;
  const configSource = await resolveBootstrapConfigSource(cwdAbsolute, swimlane.worktree_path);
  const repoPath =
    swimlane.repo_path ??
    (await resolveMainRepoPath(swimlane.worktree_path)) ??
    (await resolveMainRepoPath(cwdAbsolute)) ??
    null;
  const repo = repoPath ? relativizeProjectsPath(repoPath, runtime.config.projectsDir) : null;
  const config = configSource
    ? await readWorktreeConfig(configSource)
    : { copyPaths: [], postCreate: [], baseRef: null };
  return sendJson(response, 200, {
    id: swimlane.id,
    name: swimlane.name,
    repoPath,
    repo,
    worktreePath: swimlane.worktree_path,
    branch,
    baseBranch: swimlane.base_branch,
    cwd,
    cwdAbsolute,
    copyPaths: config.copyPaths,
    postCreate: config.postCreate,
    configuredBaseRef: config.baseRef,
  });
}
