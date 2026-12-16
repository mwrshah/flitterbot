import type { SwimlaneSummary } from "./types";

type OrderableSwimlane = Pick<SwimlaneSummary, "id" | "userId" | "status" | "pinned">;

export function swimlaneOrderGroup({ userId, status, pinned }: OrderableSwimlane): string {
  return JSON.stringify({ userId, closed: status === "closed", pinned });
}

export function groupSwimlanes<T extends OrderableSwimlane>(swimlanes: readonly T[]) {
  const groups: Record<string, T[]> = {};
  for (const swimlane of swimlanes) {
    const key = swimlaneOrderGroup(swimlane);
    groups[key] ??= [];
    groups[key].push(swimlane);
  }
  return groups;
}

export function projectRelativeMove(
  ids: readonly string[],
  activeId: string,
  neighborId: string,
): { beforeId: string | null; position: number } | null {
  const from = ids.indexOf(activeId);
  const to = ids.indexOf(neighborId);
  if (from < 0 || to < 0 || from === to) return null;

  const movingDown = from < to;
  return {
    beforeId: movingDown ? (ids[to + 1] ?? null) : neighborId,
    position: to,
  };
}
