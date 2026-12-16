import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import type {
  DownstreamSessionItem,
  SwimlanesHistoryLimit,
  SwimlanesHistoryResponse,
} from "@/lib/types";

const BASE_URL = process.env.VITE_FLITTERBOT_BASE_URL || "http://127.0.0.1:18820";
const TOKEN = process.env.VITE_FLITTERBOT_TOKEN || "";

async function swimlanesRequest(
  path: string,
  init?: RequestInit,
  timeoutMs = 8_000,
): Promise<unknown> {
  const url = `${BASE_URL.replace(/\/$/, "")}${path}`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    ...(init?.headers as Record<string, string> | undefined),
  };

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
  const res = await fetch(url, { ...init, headers, signal });
  if (!res.ok) throw await responseError(res, path);
  return res.json();
}

async function responseError(res: Response, path: string): Promise<Error> {
  const body = await res.text().catch(() => "");
  const message = extractErrorMessage(body) ?? `${res.status} ${res.statusText}`;

  console.error("flitterbot swimlanes request failed", {
    path,
    status: res.status,
    statusText: res.statusText,
    body,
  });

  return new Error(message);
}

function extractErrorMessage(body: string): string | null {
  if (!body.trim()) return null;

  try {
    const parsed = JSON.parse(body) as unknown;
    if (typeof parsed === "object" && parsed && "error" in parsed) {
      const error = (parsed as { error?: unknown }).error;
      if (typeof error === "string" && error.trim()) return error;
    }
  } catch {
    return body;
  }

  return body;
}

export const fetchSwimlanesHistory = createServerFn({ method: "GET" })
  .validator(
    (input: {
      swimlaneId?: string;
      surface?: "input" | "agent";
      before?: string;
      limit?: SwimlanesHistoryLimit;
    }) => input,
  )
  .handler(async ({ data }): Promise<SwimlanesHistoryResponse> => {
    const qs = new URLSearchParams([
      ...(data.surface ? [["surface", data.surface] as [string, string]] : []),
      ...(data.before ? [["before", data.before] as [string, string]] : []),
      ...(data.limit ? [["limit", String(data.limit)] as [string, string]] : []),
    ]).toString();
    const resource = data.swimlaneId
      ? `/api/streams/${encodeURIComponent(data.swimlaneId)}/history`
      : "/api/streams/history";
    const path = qs ? `${resource}?${qs}` : resource;
    try {
      return (await swimlanesRequest(
        path,
        { signal: getRequest().signal },
        data.limit === "all" ? 30_000 : 8_000,
      )) as SwimlanesHistoryResponse;
    } catch (err) {
      console.error(
        "fetchSwimlanesHistory failed (swimlaneId=%s, surface=%s):",
        data.swimlaneId ?? "none",
        data.surface ?? "none",
        err,
      );
      throw err;
    }
  });

export const fetchDownstreamSessions = createServerFn({ method: "GET" })
  .validator((input: { swimlaneId: string }) => input)
  .handler(async ({ data }): Promise<DownstreamSessionItem[]> => {
    const path = `/api/streams/${encodeURIComponent(data.swimlaneId)}/sessions`;
    try {
      const res = (await swimlanesRequest(path)) as { items: DownstreamSessionItem[] };
      return res.items;
    } catch (err) {
      console.error("fetchDownstreamSessions failed (swimlaneId=%s):", data.swimlaneId, err);
      throw err;
    }
  });

export type SwimlaneInfo = {
  id: string;
  name: string | null;
  repoPath: string | null;
  repo: string | null;
  worktreePath: string | null;
  branch: string | null;
  baseBranch: string | null;
  cwd: string | null;
  cwdAbsolute: string | null;
  copyPaths: string[];
  postCreate: string[];
  configuredBaseRef: string | null;
};

export const setSwimlaneCwd = createServerFn({ method: "POST" })
  .validator((input: { swimlaneId: string; cwd: string }) => input)
  .handler(async ({ data }): Promise<{ ok: true; id: string; cwd: string }> => {
    return (await swimlanesRequest(`/api/streams/${encodeURIComponent(data.swimlaneId)}/cwd`, {
      method: "POST",
      body: JSON.stringify({ cwd: data.cwd }),
    })) as { ok: true; id: string; cwd: string };
  });

export const fetchSwimlanesWorktree = createServerFn({ method: "GET" })
  .validator((input: { swimlaneId: string }) => input)
  .handler(async ({ data }): Promise<SwimlaneInfo | null> => {
    const path = `/api/streams/${encodeURIComponent(data.swimlaneId)}/worktree`;
    try {
      return (await swimlanesRequest(path)) as SwimlaneInfo;
    } catch {
      return null;
    }
  });

export type DiffResult =
  | { mode: "diff"; diff: string }
  | { mode: "summary"; stat: string; files: number; insertions: number; deletions: number };

export const fetchSwimlanesDiff = createServerFn({ method: "GET" })
  .validator((input: { swimlaneId: string }) => input)
  .handler(async ({ data }): Promise<DiffResult | null> => {
    const url = `${BASE_URL.replace(/\/$/, "")}/api/streams/${encodeURIComponent(data.swimlaneId)}/diff`;
    const headers: Record<string, string> = {
      ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
    };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (res.status === 204) return null;
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return (await res.json()) as DiffResult;
    } finally {
      clearTimeout(timeout);
    }
  });
