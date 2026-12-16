import { useQuery } from "@tanstack/react-query";
import {
  createFileRoute,
  type ErrorComponentProps,
  getRouteApi,
  redirect,
  useNavigate,
} from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import type { Layout as PanelLayout } from "react-resizable-panels";
import { ChatPanel } from "@/components/chat-panel";
import { Group, Panel, VerticalSeparator } from "@/components/common/resizable";
import { DownstreamSessionsPanel } from "@/components/downstream-sessions-panel";
import { useSwimlaneChat } from "@/hooks/use-swimlane-chat";
import { parsePanelLayout, useUserConfig } from "@/hooks/use-user-config";
import { useWhyDidYouRender } from "@/hooks/use-why-did-you-render";
import {
  statusQueryOptions,
  swimlanesDownstreamSessionsQueryOptions,
  swimlanesHistoryInfiniteQueryOptions,
  swimlanesWorktreeQueryOptions,
} from "@/lib/queries";
import { getSwimlaneRecoveryKind } from "@/lib/swimlane-recovery";
import { isKnownSwimlane } from "@/lib/swimlane-route-targets";

export const Route = createFileRoute("/$id")({
  staticData: {
    wsMode: "swimlane",
  },
  loader: async ({ params, context }) => {
    const status = await context.queryClient
      .ensureQueryData(statusQueryOptions(context.apiClient))
      .catch(() => undefined);
    if (status && !isKnownSwimlane(status, params.id)) {
      throw redirect({ to: "/" });
    }

    await Promise.all([
      context.queryClient.ensureInfiniteQueryData(swimlanesHistoryInfiniteQueryOptions(params.id)),
      context.queryClient.prefetchQuery(swimlanesDownstreamSessionsQueryOptions(params.id)),
      context.queryClient.prefetchQuery(swimlanesWorktreeQueryOptions(params.id)),
    ]);
  },
  head: () => ({
    meta: [{ title: "Flitterbot" }],
  }),
  errorComponent: ({ error }: ErrorComponentProps) => (
    <div className="flex h-full items-center justify-center p-8 text-status-crashed">
      <p>Failed to load session history: {String(error)}</p>
    </div>
  ),
  component: SwimlaneRoute,
});

const SWIMLANES_MAIN_KEY = "panel:streams-main";
const SWIMLANES_MAIN_DEFAULT: Record<string, number> = { chat: 50, downstream: 50 };

function SwimlaneRoute() {
  useWhyDidYouRender?.("SwimlaneRoute", {});
  const { config, setConfig } = useUserConfig();
  const swimlanesLayout = parsePanelLayout(config, SWIMLANES_MAIN_KEY, SWIMLANES_MAIN_DEFAULT);
  const { id } = Route.useParams();
  const rootApi = getRouteApi("__root__");
  const { apiClient } = rootApi.useRouteContext();
  const navigate = useNavigate();
  const { data: status } = useQuery(statusQueryOptions(apiClient));
  const defaultId = status?.defaultSwimlaneId;
  const previousDefaultSwimlaneIdRef = useRef(defaultId);

  useEffect(() => {
    const previousDefaultSwimlaneId = previousDefaultSwimlaneIdRef.current;
    if (defaultId) previousDefaultSwimlaneIdRef.current = defaultId;

    if (!previousDefaultSwimlaneId || !defaultId) return;
    if (id !== previousDefaultSwimlaneId || id === defaultId) return;
    navigate({
      to: "/$id",
      params: { id: defaultId },
      replace: true,
    });
  }, [defaultId, id, navigate]);

  const swimlane = status?.swimlanes.find((candidate) => candidate.id === id);
  const recoveryKind = getSwimlaneRecoveryKind(swimlane);

  const {
    timeline,
    pruneRevision,
    userMessageIndex,
    turnQueue,
    onSendMessage,
    isSessionBusy,
    isSessionCompacting,
    contextUsage,
    loadPreviousPage,
    hasPreviousPage,
    isFetchingPreviousPage,
  } = useSwimlaneChat(id);

  return (
    <Group
      orientation="horizontal"
      resizePreviewMode="separator"
      className="h-full"
      style={{ overflow: "visible" }}
      defaultLayout={swimlanesLayout}
      onLayoutChanged={(layout: PanelLayout) =>
        setConfig(SWIMLANES_MAIN_KEY, JSON.stringify(layout))
      }
    >
      <Panel id="chat" defaultSize="50%" minSize="30%" style={{ overflow: "visible" }}>
        <ChatPanel
          swimlaneId={id}
          primary={id === defaultId}
          swimlane={swimlane}
          timeline={timeline}
          pruneRevision={pruneRevision}
          userMessageIndex={userMessageIndex}
          turnQueue={turnQueue}
          isSessionBusy={isSessionBusy}
          isSessionCompacting={isSessionCompacting}
          contextUsage={contextUsage}
          onSendMessage={onSendMessage}
          onLoadPrevious={loadPreviousPage}
          hasPreviousPage={hasPreviousPage}
          isFetchingPreviousPage={isFetchingPreviousPage}
          recoveryKind={recoveryKind}
          messageInputDisabled={!swimlane}
        />
      </Panel>
      <VerticalSeparator />
      <Panel id="downstream" defaultSize="50%" minSize="25%" collapsible collapsedSize="2px">
        <DownstreamSessionsPanel
          key={id}
          swimlaneId={id}
          swimlaneStatus={swimlane?.status}
          showDueTasks={id === defaultId}
          showSettings={id === defaultId}
        />
      </Panel>
    </Group>
  );
}
