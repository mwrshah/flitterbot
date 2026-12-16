import type { SwimlaneSummary } from "./types";

export type SwimlaneMove = { swimlaneId: string; beforeId: string | null; offset: number };

type Lane = Pick<SwimlaneSummary, "id" | "userId" | "status" | "pinned">;

export function swimlaneSiblings(lanes: readonly Lane[], id: string) {
  const source = lanes.find((lane) => lane.id === id);
  if (!source) return [];
  return lanes
    .filter(
      (lane) =>
        lane.userId === source.userId &&
        lane.pinned === source.pinned &&
        (lane.status === "closed") === (source.status === "closed"),
    )
    .map((lane) => lane.id);
}

export function swimlaneGap(ids: readonly string[], source: string) {
  const origin = ids.indexOf(source);
  const remaining = ids.filter((id) => id !== source);
  const positions = new Map(remaining.map((id, index) => [id, index]));
  let slot = origin;
  return {
    over(id: string) {
      if (id === source) return true;
      const index = positions.get(id);
      if (index === undefined) return false;
      slot = index < slot ? index : index + 1;
      return true;
    },
    get position() {
      return slot;
    },
    get move(): SwimlaneMove | null {
      if (slot === origin) return null;
      return { swimlaneId: source, beforeId: remaining[slot] ?? null, offset: slot - origin };
    },
  };
}
