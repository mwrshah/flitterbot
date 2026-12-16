import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
  AuthFlowSnapshot,
  AuthProvidersResponse,
  CreateSwimlaneRequest,
  DirectoryCompletionsResponse,
  DirectSessionMessageResponse,
  ModelChangeAcceptedResponse,
  ModelsListResponse,
  ModelsMutationResponse,
  RemoveTurnQueueItemResponse,
  SessionDetailResponse,
  SessionSearchResponse,
  SessionsListResponse,
  SkillsListResponse,
  StatusResponse,
  TranscriptPageResponse,
} from "./types";

export type ControlSurfaceSettings = {
  baseUrl: string;
  token: string;
  useStubFallback: boolean;
};

export type FlitterbotApiClient = ReturnType<typeof createFlitterbotApiClient>;

export function createFlitterbotApiClient(getSettings: () => ControlSurfaceSettings) {
  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const { baseUrl, token } = getSettings();
    const url = `${baseUrl.replace(/\/$/, "")}${path}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(init?.headers as Record<string, string> | undefined),
    };

    const response = await fetch(url, { ...init, headers });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      throw new Error(
        typeof body?.error === "string" ? body.error : `${response.status} ${response.statusText}`,
      );
    }
    return response.json() as Promise<T>;
  }

  return {
    getStatus: () => request<StatusResponse>("/status"),

    listSessions: () => request<SessionsListResponse>("/api/sessions"),

    getSessionDetail: (sessionId: string) =>
      request<SessionDetailResponse>(`/api/sessions/${sessionId}`),

    searchSessions: (query: string) =>
      request<SessionSearchResponse>(`/api/session-search?${new URLSearchParams({ query })}`),

    getTranscript: (sessionId: string, cursor?: string, limit = 25) => {
      const params = new URLSearchParams({ limit: String(limit) });
      if (cursor) params.set("cursor", cursor);
      return request<TranscriptPageResponse>(`/api/sessions/${sessionId}/transcript?${params}`);
    },

    sendDirectSessionMessage: (sessionId: string, text: string) =>
      request<DirectSessionMessageResponse>(`/sessions/${sessionId}/message`, {
        method: "POST",
        body: JSON.stringify({ text }),
      }),

    startWhatsApp: () => request<{ ok: boolean }>("/runtime/whatsapp/start", { method: "POST" }),

    stopWhatsApp: () => request<{ ok: boolean }>("/runtime/whatsapp/stop", { method: "POST" }),

    interruptSwimlane: (swimlaneId: string) =>
      request<{ ok: boolean }>(`/api/streams/${encodeURIComponent(swimlaneId)}/interrupt`, {
        method: "POST",
      }),

    removeTurnQueueItem: (swimlaneId: string, itemId: string) =>
      request<RemoveTurnQueueItemResponse>(
        `/api/streams/${encodeURIComponent(swimlaneId)}/turn-queue/${encodeURIComponent(itemId)}`,
        { method: "DELETE" },
      ),

    reopenSwimlane: (swimlaneId: string) =>
      request<{ ok: boolean; id: string }>(
        `/api/streams/${encodeURIComponent(swimlaneId)}/reopen`,
        { method: "POST" },
      ),

    closeSwimlane: (swimlaneId: string) =>
      request<{ ok: true; id: string }>(`/api/streams/${encodeURIComponent(swimlaneId)}/close`, {
        method: "POST",
      }),

    setSwimlanePinned: (swimlaneId: string, pinned: boolean) =>
      request<{ ok: true; id: string; pinned: boolean }>(
        `/api/streams/${encodeURIComponent(swimlaneId)}/pin`,
        { method: "PUT", body: JSON.stringify({ pinned }) },
      ),

    setSwimlaneName: (swimlaneId: string, name: string) =>
      request<{ ok: true; id: string; name: string }>(
        `/api/streams/${encodeURIComponent(swimlaneId)}/name`,
        { method: "PUT", body: JSON.stringify({ name }) },
      ),

    moveSwimlane: (swimlaneId: string, beforeId: string | null) =>
      request<{ ok: true; id: string }>(`/api/streams/${encodeURIComponent(swimlaneId)}/move`, {
        method: "POST",
        body: JSON.stringify({ beforeId }),
      }),

    createSwimlane: (body?: CreateSwimlaneRequest) =>
      request<{
        ok: true;
        id: string;
        name?: string;
        warning?: string;
      }>("/api/streams", {
        method: "POST",
        body: JSON.stringify(body ?? {}),
      }),

    pruneSwimlaneHistory: (swimlaneId: string, entryId: string) =>
      request<{ ok: true; id: string; messageCount: number }>(
        `/api/streams/${encodeURIComponent(swimlaneId)}/prune`,
        {
          method: "POST",
          body: JSON.stringify({ entryId }),
        },
      ),

    forkSwimlane: (swimlaneId: string, entryId?: string) =>
      request<{ ok: true; id: string; name?: string }>(
        `/api/streams/${encodeURIComponent(swimlaneId)}/fork`,
        {
          method: "POST",
          body: JSON.stringify(entryId ? { entryId } : {}),
        },
      ),

    compactSwimlane: (swimlaneId: string, customInstructions?: string) =>
      request<{
        ok: true;
        id: string;
        messageCount: number;
        summary: string;
        firstKeptEntryId: string;
        tokensBefore: number;
      }>(`/api/streams/${encodeURIComponent(swimlaneId)}/compact`, {
        method: "POST",
        body: JSON.stringify({ customInstructions }),
      }),

    listSkills: () => request<SkillsListResponse>("/api/skills"),

    listModels: (signal?: AbortSignal) => request<ModelsListResponse>("/api/models", { signal }),

    pinModel: (id: string, pin: boolean, label?: string) =>
      request<ModelsMutationResponse>("/api/models/pin", {
        method: "POST",
        body: JSON.stringify({ id, pin, ...(label ? { label } : {}) }),
      }),

    setSwimlaneModel: (swimlaneId: string, id: string) =>
      request<ModelChangeAcceptedResponse>(`/api/streams/${encodeURIComponent(swimlaneId)}/model`, {
        method: "PUT",
        body: JSON.stringify({ id }),
      }),

    setSwimlaneThinkingLevel: (swimlaneId: string, level: ModelThinkingLevel) =>
      request<ModelChangeAcceptedResponse>(`/api/streams/${encodeURIComponent(swimlaneId)}/model`, {
        method: "PUT",
        body: JSON.stringify({ level }),
      }),

    getDirectoryCompletions: (query: string, swimlaneId?: string) => {
      const params = new URLSearchParams({ query });
      if (swimlaneId) params.set("swimlaneId", swimlaneId);
      return request<DirectoryCompletionsResponse>(`/api/directory-completions?${params}`);
    },

    listAuthProviders: () => request<AuthProvidersResponse>("/api/auth/providers"),

    startAuthLogin: (providerId: string) =>
      request<AuthFlowSnapshot>("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ providerId }),
      }),

    getAuthFlow: (flowId: string) =>
      request<AuthFlowSnapshot>(`/api/auth/flows/${encodeURIComponent(flowId)}`),

    respondAuthFlow: (flowId: string, promptId: string, value: string) =>
      request<AuthFlowSnapshot>(`/api/auth/flows/${encodeURIComponent(flowId)}/respond`, {
        method: "POST",
        body: JSON.stringify({ promptId, value }),
      }),

    cancelAuthFlow: (flowId: string) =>
      request<AuthFlowSnapshot>(`/api/auth/flows/${encodeURIComponent(flowId)}`, {
        method: "DELETE",
      }),

    logoutAuthProvider: (providerId: string) =>
      request<{ ok: true }>(`/api/auth/providers/${encodeURIComponent(providerId)}`, {
        method: "DELETE",
      }),

    getUserConfig: (userId: string) =>
      request<{ config: Record<string, string> }>(`/api/user-config/${userId}`),

    setUserConfig: (userId: string, config: Record<string, string>) =>
      request<{ ok: boolean }>(`/api/user-config/${userId}`, {
        method: "PUT",
        body: JSON.stringify({ config }),
      }),
  };
}
