import type { StatusResponse } from "@/lib/types";
import { STREAM_SHORTCUT_SLOTS } from "../../../src/shortcuts/catalog.ts";

export function isKnownSwimlane(status: StatusResponse, id: string): boolean {
  return status.swimlanes.some((swimlane) => swimlane.id === id);
}

export function getBestSwimlaneId(status: StatusResponse): string | undefined {
  return (
    status.swimlanes.find(
      (lane) => lane.id === status.defaultSwimlaneId && lane.status !== "closed",
    )?.id ?? status.swimlanes.find((swimlane) => swimlane.status !== "closed")?.id
  );
}

export function getSwimlaneShortcutTargets(
  defaultId: string | null | undefined,
  swimlanes: StatusResponse["swimlanes"] = [],
) {
  const ids =
    defaultId && swimlanes.some((lane) => lane.id === defaultId && lane.status !== "closed")
      ? [defaultId]
      : [];
  for (const lane of swimlanes) {
    if (ids.length === STREAM_SHORTCUT_SLOTS.length) break;
    if (lane.status !== "closed" && lane.id !== defaultId) ids.push(lane.id);
  }
  return ids.map((swimlaneId, index) => ({
    swimlaneId,
    slot: index + 1,
    path: `/${encodeURIComponent(swimlaneId)}`,
  }));
}
