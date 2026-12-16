import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import { isUserTimelineMessage } from "../../../src/contracts/timeline.ts";
import { toUserMessageIndexEntry } from "../../../src/contracts/user-message-index.ts";
import type {
  ConversationEventPosition,
  TurnQueueSnapshot,
} from "../../../src/contracts/websocket.ts";
import type { ChatTimelineItem, SwimlanesHistoryResponse } from "./types";

export type ConversationHistoryPage = SwimlanesHistoryResponse & { pruneRevision?: number };

export const surfaceQueryKey = ["surface-timeline"] as const;

export function historyQueryKey(swimlaneId: string) {
  return ["swimlanes-history", swimlaneId, "agent"] as const;
}

export function findHistoryQueryKey(swimlaneId: string) {
  return [...historyQueryKey(swimlaneId), "find"] as const;
}

export function latestHistoryPosition(
  queryClient: QueryClient,
  swimlaneId: string,
): ConversationEventPosition | undefined {
  const data = queryClient.getQueryData<InfiniteData<SwimlanesHistoryResponse, string | undefined>>(
    historyQueryKey(swimlaneId),
  );
  const position = data?.pages.at(-1)?.historyPosition;
  return position ? { ...position } : undefined;
}

export async function refreshHistorySnapshot(
  queryClient: QueryClient,
  swimlaneId: string,
  reason?: "prune",
): Promise<void> {
  const queryKey = historyQueryKey(swimlaneId);
  const previous =
    queryClient.getQueryData<InfiniteData<SwimlanesHistoryResponse, string | undefined>>(queryKey);
  queryClient.setQueryData<InfiniteData<SwimlanesHistoryResponse, string | undefined>>(
    queryKey,
    (current) => {
      const newestPage = current?.pages.at(-1);
      if (!newestPage) return current;
      return { pages: [newestPage], pageParams: [undefined] };
    },
  );
  void queryClient.resetQueries({ queryKey: findHistoryQueryKey(swimlaneId), exact: true });
  try {
    await queryClient.refetchQueries({ queryKey, exact: true }, { throwOnError: true });
    if (reason === "prune") {
      queryClient.setQueryData<InfiniteData<ConversationHistoryPage, string | undefined>>(
        queryKey,
        (current) => {
          if (!current?.pages.length) return current;
          const pages = [...current.pages];
          const lastIndex = pages.length - 1;
          const page = pages[lastIndex]!;
          pages[lastIndex] = { ...page, pruneRevision: (page.pruneRevision ?? 0) + 1 };
          return { ...current, pages };
        },
      );
    }
  } catch (error) {
    if (previous) queryClient.setQueryData(queryKey, previous);
    await queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
    throw error;
  }
}

export function applyTurnQueueSnapshot(
  queryClient: QueryClient,
  swimlaneId: string,
  snapshot: TurnQueueSnapshot,
): void {
  queryClient.setQueryData<InfiniteData<SwimlanesHistoryResponse, string | undefined>>(
    historyQueryKey(swimlaneId),
    (current) => {
      if (!current?.pages.length) return current;
      const newestIndex = current.pages.length - 1;
      const newestPage = current.pages[newestIndex]!;
      if (snapshot.version <= (newestPage.turnQueue?.version ?? -1)) return current;
      const pages = [...current.pages];
      pages[newestIndex] = { ...newestPage, turnQueue: snapshot };
      return { pages, pageParams: current.pageParams };
    },
  );
}

function updateNewestHistoryPage(
  queryClient: QueryClient,
  swimlaneId: string,
  update: (page: SwimlanesHistoryResponse) => SwimlanesHistoryResponse,
): void {
  queryClient.setQueryData<InfiniteData<SwimlanesHistoryResponse, string | undefined>>(
    historyQueryKey(swimlaneId),
    (current) => {
      if (!current?.pages.length) return current;
      const newestIndex = current.pages.length - 1;
      const newestPage = current.pages[newestIndex]!;
      const nextPage = update(newestPage);
      if (nextPage === newestPage) return current;
      const pages = [...current.pages];
      pages[newestIndex] = nextPage;
      return { pages, pageParams: current.pageParams };
    },
  );
}

function upsertNewestSurfaceItem(queryClient: QueryClient, incoming: ChatTimelineItem): void {
  queryClient.setQueryData<InfiniteData<SwimlanesHistoryResponse, string | undefined>>(
    surfaceQueryKey,
    (current) => {
      if (!current?.pages.length) return current;

      let foundPageIndex = -1;
      let foundItemIndex = -1;
      for (let pageIndex = 0; pageIndex < current.pages.length; pageIndex++) {
        const itemIndex = current.pages[pageIndex]!.items.findIndex(
          (item) => item.id === incoming.id,
        );
        if (itemIndex >= 0) {
          foundPageIndex = pageIndex;
          foundItemIndex = itemIndex;
          break;
        }
      }

      const pageIndex = foundPageIndex >= 0 ? foundPageIndex : current.pages.length - 1;
      const page = current.pages[pageIndex]!;
      const items = [...page.items];
      if (foundItemIndex >= 0) items[foundItemIndex] = incoming;
      else items.push(incoming);

      const pages = [...current.pages];
      pages[pageIndex] = { ...page, items };
      return { pages, pageParams: current.pageParams };
    },
  );
}

export function createSurfaceLiveUpdater(
  queryClient: QueryClient,
  ensureSurfaceData: () => Promise<unknown>,
): { update(item: ChatTimelineItem): Promise<void>; dispose(): void } {
  const pending = new Map<string, ChatTimelineItem>();
  let flushing: Promise<void> | undefined;
  let disposed = false;

  const flush = async () => {
    while (!disposed && pending.size > 0) {
      await queryClient.cancelQueries({ queryKey: surfaceQueryKey, exact: true });
      if (disposed) return;
      if (!queryClient.getQueryData(surfaceQueryKey)) await ensureSurfaceData();
      if (disposed || !queryClient.getQueryData(surfaceQueryKey)) return;

      const batch = [...pending.values()];
      if (disposed) return;
      pending.clear();
      for (const item of batch) upsertNewestSurfaceItem(queryClient, item);
    }
  };

  const scheduleFlush = () => {
    if (disposed || flushing || pending.size === 0) return;
    flushing = flush()
      .catch(() => {})
      .finally(() => {
        flushing = undefined;
        if (queryClient.getQueryData(surfaceQueryKey)) scheduleFlush();
      });
  };

  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.query.queryHash === JSON.stringify(surfaceQueryKey) && event.query.state.data) {
      scheduleFlush();
    }
  });

  return {
    update(item) {
      pending.set(item.id, item);
      scheduleFlush();
      return flushing ?? Promise.resolve();
    },
    dispose() {
      disposed = true;
      pending.clear();
      unsubscribe();
    },
  };
}

export function upsertNewestHistoryItems(
  queryClient: QueryClient,
  swimlaneId: string,
  incoming: ChatTimelineItem[],
): void {
  if (!incoming.length) return;
  updateNewestHistoryPage(queryClient, swimlaneId, (page) => {
    const indexes = new Map(page.items.map((item, index) => [item.id, index]));
    const items = [...page.items];
    let userMessageIndex = page.userMessageIndex;

    for (const item of incoming) {
      const index = indexes.get(item.id);
      if (index === undefined) {
        indexes.set(item.id, items.length);
        items.push(item);
      } else {
        items[index] = item;
      }

      const userMessagePosition =
        userMessageIndex?.findIndex((entry) => entry.id === item.id) ?? -1;
      if (userMessageIndex && isUserTimelineMessage(item)) {
        const entry = toUserMessageIndexEntry(item);
        if (userMessagePosition < 0) {
          userMessageIndex = [...userMessageIndex, entry];
        } else if (userMessageIndex[userMessagePosition]?.content !== entry.content) {
          userMessageIndex = [...userMessageIndex];
          userMessageIndex[userMessagePosition] = entry;
        }
      } else if (userMessageIndex && userMessagePosition >= 0) {
        userMessageIndex = [...userMessageIndex];
        userMessageIndex.splice(userMessagePosition, 1);
      }
    }

    return {
      ...page,
      items,
      ...(userMessageIndex ? { userMessageIndex } : {}),
    };
  });
}
