import type { SwimlaneSummary } from "@/lib/types";

export type SwimlaneRecoveryKind = "closed" | "dead";

export function getSwimlaneRecoveryKind(
  swimlane: Pick<SwimlaneSummary, "status"> | undefined,
): SwimlaneRecoveryKind | undefined {
  if (swimlane?.status === "closed") return "closed";
  if (swimlane?.status === "crashed") return "dead";
  return undefined;
}
