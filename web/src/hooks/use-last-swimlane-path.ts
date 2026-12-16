import { useRouterState } from "@tanstack/react-router";

let lastSwimlanePath = "/";

export function useLastSwimlanePath(): string {
  const path = useRouterState({
    select: (state) =>
      state.matches.some((match) => match.routeId === "/$id") ? state.location.pathname : undefined,
  });
  if (typeof window === "undefined") return path ?? "/";
  if (path) lastSwimlanePath = path;
  return lastSwimlanePath;
}

export function getLastSwimlanePath(): string {
  return lastSwimlanePath;
}
