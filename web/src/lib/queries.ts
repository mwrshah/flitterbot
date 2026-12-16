import { infiniteQueryOptions, keepPreviousData, queryOptions } from "@tanstack/react-query";
import type { FlitterbotApiClient } from "@/lib/api";
import {
  type ConversationHistoryPage,
  findHistoryQueryKey,
  historyQueryKey,
  surfaceQueryKey,
} from "@/lib/conversation-history";
import { INTERNAL_COMMANDS } from "@/lib/internal-commands";
import type {
  DirectoryCompletionsResponse,
  DownstreamSessionItem,
  DueTasksResponse,
  SkillPickerItem,
} from "@/lib/types";
import { fetchDirectoryCompletions } from "@/server/directory-completions";
import {
  type DiffResult,
  fetchDownstreamSessions,
  fetchSwimlanesDiff,
  fetchSwimlanesHistory,
  fetchSwimlanesWorktree,
  type SwimlaneInfo,
} from "@/server/swimlanes";
import { fetchDueTasks } from "@/server/tasks";
import { fetchUserConfig } from "@/server/user-config";

export function statusQueryOptions(apiClient: FlitterbotApiClient) {
  return {
    queryKey: ["status"] as const,
    queryFn: () => apiClient.getStatus(),
    staleTime: 3_000,
  };
}

const SWIMLANES_HISTORY_INITIAL_VISIBLE_ROW_LIMIT = 30;
const SWIMLANES_HISTORY_PAGE_VISIBLE_ROW_LIMIT = 10;
const SWIMLANES_HISTORY_GC_TIME_MS = 30_000;

export function swimlanesHistoryInfiniteQueryOptions(swimlaneId: string) {
  return infiniteQueryOptions({
    queryKey: historyQueryKey(swimlaneId),
    queryFn: async ({ pageParam, client, queryKey }): Promise<ConversationHistoryPage> => {
      const snapshot = await fetchSwimlanesHistory({
        data: {
          swimlaneId,
          surface: "agent",
          limit: pageParam
            ? SWIMLANES_HISTORY_PAGE_VISIBLE_ROW_LIMIT
            : SWIMLANES_HISTORY_INITIAL_VISIBLE_ROW_LIMIT,
          ...(pageParam ? { before: pageParam } : {}),
        },
      });
      const current = client.getQueryData<{ pages: ConversationHistoryPage[] }>(queryKey);
      return { ...snapshot, pruneRevision: current?.pages.at(-1)?.pruneRevision ?? 0 };
    },
    initialPageParam: undefined as string | undefined,
    getPreviousPageParam: (firstPage) => firstPage.olderPageCursor ?? undefined,
    getNextPageParam: () => undefined,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: SWIMLANES_HISTORY_GC_TIME_MS,
  });
}

export function conversationFindHistoryQueryOptions(swimlaneId: string) {
  return queryOptions({
    queryKey: findHistoryQueryKey(swimlaneId),
    queryFn: ({ signal }) =>
      fetchSwimlanesHistory({
        signal,
        data: { swimlaneId, surface: "agent", limit: "all" },
      }),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: false,
  });
}

export const DUE_TASKS_QUERY_KEY = ["due-tasks"] as const;

export function dueTasksQueryOptions() {
  return queryOptions({
    queryKey: DUE_TASKS_QUERY_KEY,
    queryFn: (): Promise<DueTasksResponse> => fetchDueTasks(),
    staleTime: 30_000,
  });
}

export function swimlanesDownstreamSessionsQueryOptions(swimlaneId: string, enabled = true) {
  return {
    queryKey: ["swimlanes-downstream-sessions", swimlaneId] as const,
    queryFn: (): Promise<DownstreamSessionItem[]> =>
      fetchDownstreamSessions({ data: { swimlaneId } }),
    enabled: !!swimlaneId && enabled,
    staleTime: 30_000,
  };
}

export function swimlanesWorktreeQueryOptions(swimlaneId: string) {
  return {
    queryKey: ["swimlanes-worktree", swimlaneId] as const,
    queryFn: (): Promise<SwimlaneInfo | null> => fetchSwimlanesWorktree({ data: { swimlaneId } }),
    enabled: !!swimlaneId,
    staleTime: 30_000,
  };
}

export function swimlanesDiffQueryOptions(swimlaneId: string, enabled: boolean) {
  return {
    queryKey: ["swimlanes-diff", swimlaneId] as const,
    queryFn: (): Promise<DiffResult | null> => fetchSwimlanesDiff({ data: { swimlaneId } }),
    enabled: !!swimlaneId && enabled,
    staleTime: 10_000,
  };
}

export function userConfigQueryOptions() {
  return {
    queryKey: ["user-config"] as const,
    queryFn: async () => {
      try {
        return await fetchUserConfig();
      } catch {
        return {};
      }
    },
    staleTime: 30_000,
  };
}

export function surfaceTimelineInfiniteQueryOptions() {
  return infiniteQueryOptions({
    queryKey: surfaceQueryKey,
    queryFn: async ({ pageParam }) =>
      fetchSwimlanesHistory({
        data: {
          surface: "input",
          limit: pageParam
            ? SWIMLANES_HISTORY_PAGE_VISIBLE_ROW_LIMIT
            : SWIMLANES_HISTORY_INITIAL_VISIBLE_ROW_LIMIT,
          ...(pageParam ? { before: pageParam } : {}),
        },
      }),
    initialPageParam: undefined as string | undefined,
    getPreviousPageParam: (firstPage) => firstPage.olderPageCursor ?? undefined,
    getNextPageParam: () => undefined,
    staleTime: Number.POSITIVE_INFINITY,
  });
}

export function skillsQueryOptions(apiClient: FlitterbotApiClient) {
  return {
    queryKey: ["skills"] as const,
    queryFn: async (): Promise<SkillPickerItem[]> => {
      const res = await apiClient.listSkills();
      return [...INTERNAL_COMMANDS, ...res.items];
    },
    retry: 5,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  };
}

export function sessionSearchQueryOptions(
  apiClient: FlitterbotApiClient,
  query: string,
  enabled: boolean,
) {
  return {
    queryKey: ["session-search", query] as const,
    queryFn: () => apiClient.searchSessions(query),
    enabled,
    placeholderData: keepPreviousData,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  };
}

export function directoryCompletionsQueryOptions(
  query: string,
  enabled: boolean,
  opts?: { swimlaneId?: string; baseCwd?: string; directoriesOnly?: boolean },
) {
  const swimlaneId = opts?.swimlaneId;
  const baseCwd = opts?.baseCwd;
  const directoriesOnly = opts?.directoriesOnly ?? false;
  return {
    queryKey: [
      "directory-completions",
      query,
      swimlaneId ?? "",
      baseCwd ?? "",
      directoriesOnly,
    ] as const,
    queryFn: (): Promise<DirectoryCompletionsResponse> =>
      fetchDirectoryCompletions({
        data: { query, swimlaneId, baseCwd, directoriesOnly },
      }),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 5_000,
  };
}
