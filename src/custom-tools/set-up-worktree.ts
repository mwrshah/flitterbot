import { exec as cpExec } from "node:child_process";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { BlackboardDatabase } from "../blackboard/db.ts";
import { getSwimlaneById, setSwimlaneRepo } from "../blackboard/swimlanes.ts";
import type { SwimlaneRow } from "../contracts/index.ts";
import {
  buildDiscoveryAdvisory,
  isConfigured,
  readWorktreeConfig,
  type WorktreeBootstrapConfig,
} from "../swimlanes/worktree-config.ts";
import { checkWorktreeLink } from "../swimlanes/worktree-link.ts";

const execPromise = promisify(cpExec);

type SetUpWorktreeMode = "inspect" | "apply";

type SetUpWorktreeResult = {
  ok: boolean;
  swimlaneId: string;
  worktreePath?: string;
  branchName?: string;
  message: string;
};

const UNCONFIGURED_WORKTREE_AGENT_INSTRUCTIONS = [
  "Action needed before setting up a worktree:",
  "1. First explore the repo context to suggest candidates for post-create hooks. Use the discovery output below as a starting point: env/secret files are candidates for flitterbot.copyPath, and package ecosystems are candidates for flitterbot.postCreate.",
  "2. Suggest options to the user. Say which env files were turned up, which post-create hooks look appropriate, and ask the user what their decision is on the worktree configuration.",
  "3. Ask the user what the baseRef should be.",
  "4. Persist the user's chosen recipe with git config flitterbot.baseRef and repeated git config --add flitterbot.copyPath/postCreate, then retry set_up_worktree with mode:apply.",
].join("\n");

const NON_GIT_WORKTREE_AGENT_INSTRUCTIONS = [
  "Action needed before setting up a worktree:",
  "1. This cwd is not inside a git repo, so first identify the intended repository or ask the user which repo/cwd to use.",
  "2. Retry set_up_worktree from inside the intended git repository.",
].join("\n");

async function exec(cmd: string, cwd: string, timeoutMs = 30_000): Promise<string> {
  const { stdout } = await execPromise(cmd, { cwd, timeout: timeoutMs });
  return stdout.trim();
}

async function getHighestBranchNumber(repoPath: string): Promise<number> {
  try {
    const output = await exec(
      "git for-each-ref --format='%(refname:short)' refs/heads/ refs/remotes/origin/",
      repoPath,
      10_000,
    );
    if (!output) return 0;
    const numbers = output
      .split("\n")
      .map((name) => name.replace(/^origin\//, ""))
      .map((name) => {
        const match = name.match(/^(\d+)-/);
        return match ? parseInt(match[1]!, 10) : Number.NaN;
      })
      .filter((n) => !Number.isNaN(n));
    return numbers.length > 0 ? Math.max(...numbers) : 0;
  } catch {
    return 0;
  }
}

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

async function createWorktree(
  repoPath: string,
  branchName: string,
  baseRef: string,
): Promise<{ worktreePath: string }> {
  const repoDir = path.basename(repoPath);
  const worktreePath = path.resolve(repoPath, "..", `${repoDir}-worktrees`, branchName);
  await exec("git fetch origin", repoPath, 30_000);
  await exec(
    `git worktree add ${JSON.stringify(worktreePath)} -b ${JSON.stringify(branchName)} ${JSON.stringify(baseRef)}`,
    repoPath,
    30_000,
  );
  return { worktreePath };
}

function runCopyPaths(repoPath: string, worktreePath: string, copyPaths: string[]): string[] {
  const results: string[] = [];
  for (const rel of copyPaths) {
    const src = path.resolve(repoPath, rel);
    const dest = path.resolve(worktreePath, rel);
    if (!src.startsWith(repoPath) || !dest.startsWith(worktreePath)) {
      results.push(`${rel} (skipped: escapes repo)`);
      continue;
    }
    if (!existsSync(src)) {
      results.push(`${rel} (skipped: not found in main repo)`);
      continue;
    }
    try {
      mkdirSync(path.dirname(dest), { recursive: true });
      cpSync(src, dest, { recursive: true });
      results.push(`${rel} (ok)`);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      results.push(`${rel} (failed: ${msg})`);
    }
  }
  return results;
}

async function runPostCreate(worktreePath: string, postCreate: string[]): Promise<string[]> {
  const results: string[] = [];
  for (const cmd of postCreate) {
    try {
      await exec(cmd, worktreePath, 300_000);
      results.push(`${cmd} (ok)`);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      results.push(`${cmd} (failed: ${msg})`);
    }
  }
  return results;
}

function runBootstrap(
  repoPath: string,
  worktreePath: string,
  config: WorktreeBootstrapConfig,
): Promise<string> {
  const copyResults = runCopyPaths(repoPath, worktreePath, config.copyPaths);
  return runPostCreate(worktreePath, config.postCreate).then((hookResults) => {
    const parts: string[] = [];
    if (copyResults.length > 0) parts.push(`\nCopied: ${copyResults.join(", ")}`);
    if (hookResults.length > 0) parts.push(`\npostCreate: ${hookResults.join(", ")}`);
    return parts.join("");
  });
}

async function resolveMainWorktreePath(repoPath: string): Promise<string> {
  const output = await exec("git worktree list --porcelain", repoPath, 10_000);
  const firstWorktree = output
    .split("\n")
    .find((line) => line.startsWith("worktree "))
    ?.slice("worktree ".length)
    .trim();
  return firstWorktree || repoPath;
}

async function tryHeadBranch(dir: string): Promise<string | null> {
  if (!existsSync(dir)) return null;
  let branch: string;
  try {
    branch = (await exec("git rev-parse --abbrev-ref HEAD", dir, 5_000)).trim();
  } catch {
    return null;
  }
  if (!branch || branch === "HEAD") return null;
  return branch;
}

async function resolveBaseRef(
  repoPath: string,
  orchestratorCwd: string,
  config: WorktreeBootstrapConfig,
  baseRef?: string,
): Promise<
  | { ok: true; resolvedBaseRef: string; normalizedBase: string; note: string }
  | { ok: false; message: string }
> {
  let resolvedBaseRef: string;
  let note = "";
  if (baseRef) {
    resolvedBaseRef = baseRef;
    note = `\nBase: '${resolvedBaseRef}' (explicit base_ref).`;
  } else if (config.baseRef) {
    resolvedBaseRef = config.baseRef;
    note = `\nBase: '${resolvedBaseRef}' (from flitterbot.baseRef config).`;
  } else {
    const cwdBranch = await tryHeadBranch(orchestratorCwd);
    const repoBranch = cwdBranch ? null : await tryHeadBranch(repoPath);
    const fallback = cwdBranch ?? repoBranch;
    if (!fallback) {
      return {
        ok: false,
        message: `Could not resolve a fork base: orchestrator cwd (${orchestratorCwd}) and repo (${repoPath}) have no checked-out branch (missing, not a repo, or detached HEAD). Pass base_ref explicitly or set git config flitterbot.baseRef.`,
      };
    }
    resolvedBaseRef = fallback;
    const source = cwdBranch ? "orchestrator cwd's checked-out HEAD" : "repo's checked-out HEAD";
    note = `\nBase: '${resolvedBaseRef}' (default = ${source}; not configured). To pin the fork base from inside this repo/worktree, run: git config flitterbot.baseRef <branch-or-origin/branch>`;
  }

  const SHA_RE = /^[0-9a-f]{7,40}$/i;
  if (SHA_RE.test(resolvedBaseRef)) {
    return {
      ok: false,
      message: `baseRef "${resolvedBaseRef}" looks like a commit SHA. Please provide a branch name (e.g. "main" or "origin/develop").`,
    };
  }
  try {
    const isTag = await exec(`git tag -l ${JSON.stringify(resolvedBaseRef)}`, repoPath, 5_000);
    if (isTag)
      return {
        ok: false,
        message: `baseRef "${resolvedBaseRef}" is a tag, not a branch. Please provide a branch name.`,
      };
  } catch {}
  try {
    await exec(`git rev-parse --verify ${JSON.stringify(resolvedBaseRef)}`, repoPath, 5_000);
  } catch {
    return {
      ok: false,
      message: `baseRef "${resolvedBaseRef}" does not resolve to a known branch. Check the name and try again.`,
    };
  }

  return {
    ok: true,
    resolvedBaseRef,
    normalizedBase: resolvedBaseRef.replace(/^origin\//, ""),
    note,
  };
}

async function buildInspectMessage(
  repoPath: string,
  swimlane: SwimlaneRow,
  config: WorktreeBootstrapConfig,
  orchestratorCwd: string,
): Promise<string> {
  const configLines = [
    `Inspect: set_up_worktree`,
    `Repo: ${repoPath}`,
    `Swimlane worktree: ${swimlane.worktree_path ?? "none"}`,
    `Recorded base_ref: ${swimlane.base_branch ?? "none"}`,
    `Configured baseRef: ${config.baseRef ?? "none"}`,
    `copyPath: ${config.copyPaths.join(", ") || "none"}`,
    `postCreate: ${config.postCreate.join("; ") || "none"}`,
  ];

  const base = await resolveBaseRef(repoPath, orchestratorCwd, config);
  if (base.ok) configLines.push(`Resolved create base_ref: ${base.normalizedBase}`);

  if (isConfigured(config)) {
    const slug = slugify(swimlane.name);
    const nextNum = (await getHighestBranchNumber(repoPath)) + 1;
    const branch = `${String(nextNum).padStart(3, "0")}-${slug}`;
    const worktreePath = path.resolve(
      repoPath,
      "..",
      `${path.basename(repoPath)}-worktrees`,
      branch,
    );
    configLines.push(
      `Apply with no path would ${swimlane.worktree_path && existsSync(swimlane.worktree_path) ? "refuse because the swimlane already has a worktree" : "create a new worktree"}.`,
      `Planned branch: ${branch}`,
      `Planned path: ${worktreePath}`,
    );
    return configLines.join("\n");
  }

  return [
    ...configLines,
    "",
    "No [flitterbot] worktree bootstrap config found. No worktree can be applied until config exists.",
    UNCONFIGURED_WORKTREE_AGENT_INSTRUCTIONS,
    await buildDiscoveryAdvisory(repoPath, config, "discovery"),
  ].join("\n\n");
}

export async function executeSetUpWorktree(
  blackboard: BlackboardDatabase,
  swimlaneId: string,
  orchestratorCwd: string,
  mode: SetUpWorktreeMode,
  baseRef?: string,
  force = false,
  targetPath?: string,
): Promise<SetUpWorktreeResult> {
  const swimlane = getSwimlaneById(blackboard, swimlaneId);
  if (!swimlane) {
    return {
      ok: false,
      swimlaneId,
      message: `Swimlane ${swimlaneId} not found`,
    };
  }
  if (swimlane.status === "closed") {
    return {
      ok: false,
      swimlaneId,
      message: `Swimlane ${swimlaneId} is closed`,
    };
  }

  let currentWorktreePath: string;
  let repoPath: string;
  try {
    currentWorktreePath = await exec("git rev-parse --show-toplevel", orchestratorCwd, 5_000);
    repoPath = await resolveMainWorktreePath(currentWorktreePath);
  } catch (error: unknown) {
    return {
      ok: false,
      swimlaneId,
      message: [
        `Could not resolve repo_path: orchestrator cwd ${orchestratorCwd} is not inside a git repo (${error instanceof Error ? error.message : String(error)}). NO worktree was created.`,
        NON_GIT_WORKTREE_AGENT_INSTRUCTIONS,
      ].join("\n\n"),
    };
  }

  if (mode !== "inspect" && mode !== "apply") {
    return { ok: false, swimlaneId, message: `mode is required and must be "inspect" or "apply".` };
  }

  const config = await readWorktreeConfig(repoPath);

  if (mode === "inspect") {
    if (baseRef || force || targetPath) {
      return {
        ok: false,
        swimlaneId,
        message: `set_up_worktree inspect does not accept path/base_ref/force. Run set_up_worktree with mode:"inspect" only.`,
      };
    }
    return {
      ok: true,
      swimlaneId,
      worktreePath: swimlane.worktree_path ?? undefined,
      message: await buildInspectMessage(repoPath, swimlane, config, orchestratorCwd),
    };
  }

  if (!isConfigured(config)) {
    return {
      ok: false,
      swimlaneId,
      message: [
        "No [flitterbot] worktree bootstrap config found in this repo's .git/config. No changes made.",
        UNCONFIGURED_WORKTREE_AGENT_INSTRUCTIONS,
        await buildDiscoveryAdvisory(repoPath, config, "discovery"),
      ].join("\n\n"),
    };
  }

  if (force && targetPath) {
    return {
      ok: false,
      swimlaneId,
      message: `force:true means mint a fresh worktree; path means attach an existing worktree. Pass one or the other, not both.`,
    };
  }

  if (targetPath && !baseRef) {
    return {
      ok: false,
      swimlaneId,
      message: `Attaching an existing worktree requires base_ref so the swimlane's merge target is explicit. No changes made.`,
    };
  }

  const base = await resolveBaseRef(repoPath, orchestratorCwd, config, baseRef);
  if (!base.ok) return { ok: false, swimlaneId, message: base.message };
  const { resolvedBaseRef, normalizedBase, note: baseRefNote } = base;

  if (targetPath) {
    const attachPath = path.resolve(orchestratorCwd, targetPath);
    if (swimlane.worktree_path && existsSync(swimlane.worktree_path)) {
      const current = path.resolve(swimlane.worktree_path);
      if (current !== attachPath) {
        return {
          ok: false,
          swimlaneId,
          message: `Swimlane '${swimlane.name}' already has a worktree at ${swimlane.worktree_path}. Refusing to replace it with ${attachPath}.`,
        };
      }
    }
    const check = checkWorktreeLink(attachPath, repoPath);
    if (!check.ok)
      return {
        ok: false,
        swimlaneId,
        message: `Cannot attach worktree ${attachPath}: ${check.reason}. No changes made.`,
      };
    setSwimlaneRepo(blackboard, swimlaneId, repoPath, attachPath, normalizedBase);
    return {
      ok: true,
      swimlaneId,
      worktreePath: attachPath,
      branchName: check.branch,
      message: `Attached worktree ${attachPath} on branch ${check.branch}. Base branch recorded as ${normalizedBase}.`,
    };
  }

  let cleanupMessage = "";
  if (swimlane.worktree_path && existsSync(swimlane.worktree_path)) {
    if (baseRef && !force) {
      setSwimlaneRepo(blackboard, swimlaneId, repoPath, swimlane.worktree_path, normalizedBase);
      return {
        ok: true,
        swimlaneId,
        worktreePath: swimlane.worktree_path,
        message: `Updated swimlane '${swimlane.name}' base branch to ${normalizedBase}. Worktree checkout was not changed.`,
      };
    }
    if (!force) {
      return {
        ok: false,
        swimlaneId,
        worktreePath: swimlane.worktree_path,
        message: `Swimlane '${swimlane.name}' already has a worktree at ${swimlane.worktree_path}. No changes made. Pass force:true to mint a fresh worktree, or pass base_ref to update only the recorded merge target.`,
      };
    }
    cleanupMessage = `Old worktree delinked at ${swimlane.worktree_path} (left on disk). `;
  } else if (swimlane.worktree_path && swimlane.repo_path && swimlane.repo_path !== repoPath) {
    cleanupMessage = `Old worktree left at ${swimlane.worktree_path} (switched from ${swimlane.repo_path}). `;
  }

  const slug = slugify(swimlane.name);
  const nextNum = (await getHighestBranchNumber(repoPath)) + 1;
  const resolvedBranch = `${String(nextNum).padStart(3, "0")}-${slug}`;

  try {
    const worktrees = await exec("git worktree list --porcelain", repoPath, 10_000);
    if (worktrees.includes(`branch refs/heads/${resolvedBranch}`)) {
      const lines = worktrees.split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i] === `branch refs/heads/${resolvedBranch}`) {
          for (let j = i; j >= 0; j--) {
            if (lines[j]!.startsWith("worktree ")) {
              const existingPath = lines[j]!.slice("worktree ".length);
              setSwimlaneRepo(blackboard, swimlaneId, repoPath, existingPath, normalizedBase);
              return {
                ok: true,
                swimlaneId,
                worktreePath: existingPath,
                branchName: resolvedBranch,
                message: `${cleanupMessage}Worktree already exists at ${existingPath} on branch ${resolvedBranch}. Base branch recorded as ${normalizedBase}`,
              };
            }
          }
        }
      }
    }
  } catch {}

  try {
    const result = await createWorktree(repoPath, resolvedBranch, resolvedBaseRef);

    if (normalizedBase !== "main") {
      try {
        await exec(`git rev-parse --verify ${JSON.stringify(normalizedBase)}`, repoPath, 5_000);
      } catch {
        try {
          await exec(
            `git branch ${JSON.stringify(normalizedBase)} ${JSON.stringify(`origin/${normalizedBase}`)}`,
            repoPath,
            10_000,
          );
        } catch {}
      }
    }
    setSwimlaneRepo(blackboard, swimlaneId, repoPath, result.worktreePath, normalizedBase);

    let bootstrapSummary = "";
    try {
      bootstrapSummary = await runBootstrap(repoPath, result.worktreePath, config);
    } catch (error: unknown) {
      bootstrapSummary = `\nBootstrap error: ${error instanceof Error ? error.message : String(error)}`;
    }

    return {
      ok: true,
      swimlaneId,
      worktreePath: result.worktreePath,
      branchName: resolvedBranch,
      message: `${cleanupMessage}Worktree created at ${result.worktreePath} on branch ${resolvedBranch}${baseRefNote}${bootstrapSummary}`,
    };
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      swimlaneId,
      message: `${cleanupMessage}Failed to create worktree: ${msg}`,
    };
  }
}
