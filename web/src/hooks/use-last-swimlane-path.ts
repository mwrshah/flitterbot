import { useRouterState } from "@tanstack/react-router";
import { createContext, useEffect, useState } from "react";
import type { SwimlaneSummary } from "@/lib/types";

const STORAGE_KEY = "flitterbot.lastSwimlaneId";
export const LastSwimlanePath = createContext("/");

export function useCurrentSwimlaneId() {
  return useRouterState({
    select: (state) => state.matches.find((match) => match.routeId === "/$id")?.params.id,
  });
}

export function useLastSwimlanePath(swimlanes: readonly SwimlaneSummary[] | undefined) {
  const currentId = useCurrentSwimlaneId();
  const [lastId, setLastId] = useState<string | null>(null);

  useEffect(() => {
    if (currentId === lastId) return;
    if (currentId) setLastId(currentId);
    try {
      if (currentId) sessionStorage.setItem(STORAGE_KEY, currentId);
      else if (!lastId) setLastId(sessionStorage.getItem(STORAGE_KEY));
    } catch {}
  }, [currentId, lastId]);

  const id = currentId ?? lastId;
  return id && swimlanes?.some((lane) => lane.id === id) ? `/${encodeURIComponent(id)}` : "/";
}
