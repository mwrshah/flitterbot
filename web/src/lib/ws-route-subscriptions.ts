import type { QueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";
import type { FlitterbotWsClient } from "@/lib/ws";
import { latestHistoryPosition, surfaceQueryKey } from "./conversation-history.ts";
import { conversationState } from "./conversation-state.ts";

const INPUT_SURFACE_EVENT_TYPES = ["error", "swimlane_surfaced"];

type WsMode = "surface" | "swimlane";

type SubscriptionTarget = {
  swimlaneId: string;
  eventTypes?: string[];
};

type MatchWithWsData = {
  staticData?: { wsMode?: WsMode };
  params?: { id?: string };
};

function resolveSubscriptionTarget(router: AnyRouter): SubscriptionTarget | null {
  const matches = router.state.matches as MatchWithWsData[];
  const activeMatch = [...matches].reverse().find((match) => match.staticData?.wsMode);
  if (!activeMatch) return null;

  switch (activeMatch.staticData?.wsMode) {
    case "surface":
      return { swimlaneId: "*", eventTypes: INPUT_SURFACE_EVENT_TYPES };
    case "swimlane":
      return activeMatch.params?.id ? { swimlaneId: activeMatch.params.id } : null;
    default:
      return null;
  }
}

function sameTarget(a: SubscriptionTarget | null, b: SubscriptionTarget | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.swimlaneId !== b.swimlaneId) return false;
  if (a.eventTypes === undefined || b.eventTypes === undefined)
    return a.eventTypes === b.eventTypes;
  const bEventTypes = b.eventTypes;
  return (
    a.eventTypes.length === bEventTypes.length &&
    a.eventTypes.every((eventType, index) => eventType === bEventTypes[index])
  );
}

export function setupWsRouteSubscriptions(
  router: AnyRouter,
  queryClient: QueryClient,
  wsClient: FlitterbotWsClient,
): () => void {
  let activeTarget: SubscriptionTarget | null = null;
  let hasAppliedRoute = false;

  const apply = () => {
    const nextTarget = resolveSubscriptionTarget(router);
    if (sameTarget(activeTarget, nextTarget)) {
      hasAppliedRoute = true;
      return;
    }

    const shouldRefreshStatus =
      hasAppliedRoute && nextTarget !== null && nextTarget.swimlaneId !== "*";
    const leavingSurface = activeTarget?.swimlaneId === "*" && nextTarget?.swimlaneId !== "*";

    if (activeTarget && activeTarget.swimlaneId !== "*") {
      conversationState.clear(activeTarget.swimlaneId);
    }
    activeTarget = nextTarget;

    if (nextTarget) {
      if (nextTarget.swimlaneId !== "*") {
        wsClient.setResumePosition(
          nextTarget.swimlaneId,
          latestHistoryPosition(queryClient, nextTarget.swimlaneId),
        );
      }
      wsClient.setSessionSubscription(nextTarget.swimlaneId, nextTarget.eventTypes);
    } else {
      wsClient.clearSessionSubscription();
    }
    if (leavingSurface) {
      queryClient.removeQueries({ queryKey: surfaceQueryKey, exact: true });
    }
    if (shouldRefreshStatus) {
      void queryClient.invalidateQueries({ queryKey: ["status"] });
    }
    hasAppliedRoute = true;
  };

  apply();
  const unsubscribeRouter = router.subscribe("onResolved", apply);

  return () => {
    unsubscribeRouter();
    wsClient.clearSessionSubscription();
  };
}
