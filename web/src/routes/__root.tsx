import { Tooltip } from "@base-ui/react/tooltip";
import type { QueryClient } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import {
  createRootRouteWithContext,
  type ErrorComponentProps,
  HeadContent,
  Scripts,
} from "@tanstack/react-router";
import type * as React from "react";
import { useEffect, useMemo } from "react";
import { Toaster, toast } from "sonner";
import { AppShell } from "@/components/app-shell";
import { DefaultCatchBoundary } from "@/components/default-catch-boundary";
import { NotFound } from "@/components/not-found";
import { useGlobalShortcuts } from "@/hooks/use-global-shortcuts";
import { LastSwimlanePath, useLastSwimlanePath } from "@/hooks/use-last-swimlane-path";
import { useTheme } from "@/hooks/use-theme";
import { useWhyDidYouRender } from "@/hooks/use-why-did-you-render";
import type { FlitterbotApiClient } from "@/lib/api";
import { skillsQueryOptions, statusQueryOptions, userConfigQueryOptions } from "@/lib/queries";
import type { SettingsStore } from "@/lib/settings-store";
import { ShortcutsProvider } from "@/lib/shortcuts";
import { getSwimlaneShortcutTargets } from "@/lib/swimlane-route-targets";
import type { StatusResponse } from "@/lib/types";
import type { FlitterbotWsClient } from "@/lib/ws";
import type { WsConnectionStore } from "@/lib/ws-connection-store";
import appCss from "@/styles.css?url";
import { seo } from "@/utils/seo";

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
  apiClient: FlitterbotApiClient;
  wsClient: FlitterbotWsClient;
  wsConnectionStore: WsConnectionStore;
  settingsStore: SettingsStore;
  sendMessage: FlitterbotWsClient["sendMessage"];
  startRealtime: () => () => void;
}>()({
  loader: async ({ context }) => {
    await Promise.all([
      context.queryClient
        .ensureQueryData(statusQueryOptions(context.apiClient))
        .catch(() => undefined),
      context.queryClient.ensureQueryData(userConfigQueryOptions()).catch(() => ({})),
      context.queryClient.ensureQueryData(skillsQueryOptions(context.apiClient)).catch(() => []),
    ]);
  },
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      ...seo({
        title: "Flitterbot",
        description: "Orchestration layer for Claude Code.",
      }),
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      {
        rel: "apple-touch-icon",
        sizes: "180x180",
        href: "/apple-touch-icon.png",
      },
      {
        rel: "icon",
        type: "image/png",
        sizes: "32x32",
        href: "/favicon-32x32.png",
      },
      {
        rel: "icon",
        type: "image/png",
        sizes: "16x16",
        href: "/favicon-16x16.png",
      },
      { rel: "manifest", href: "/site.webmanifest" },
      { rel: "icon", href: "/favicon.ico" },
    ],
  }),
  errorComponent: RootError,
  notFoundComponent: RootNotFound,
  component: RootComponent,
});

function RootError(props: ErrorComponentProps) {
  useWhyDidYouRender?.("RootError", {});
  return (
    <RootDocument>
      <DefaultCatchBoundary {...props} />
    </RootDocument>
  );
}

function RootNotFound() {
  useWhyDidYouRender?.("RootNotFound", {});
  return <NotFound />;
}

function useShortcutStatus(apiClient: FlitterbotApiClient) {
  const { data, error } = useQuery({
    ...statusQueryOptions(apiClient),
    retry: 1,
    select: (d) => ({
      defaultSwimlaneId: d.defaultSwimlaneId,
      swimlanes: d.swimlanes,
      shortcuts: d.shortcuts,
    }),
  });

  useEffect(() => {
    if (error) toast.error(`Status unavailable: ${error.message}`, { id: "status-error" });
    else toast.dismiss("status-error");
  }, [error]);

  return data;
}

function RootShortcuts({ swimlanePaths }: { swimlanePaths: string[] }) {
  useWhyDidYouRender?.("RootShortcuts", {});
  useGlobalShortcuts({ swimlanePaths });
  return null;
}

function useSwimlanePaths(
  status: Pick<StatusResponse, "defaultSwimlaneId" | "swimlanes"> | undefined,
): string[] {
  return useMemo(
    () =>
      getSwimlaneShortcutTargets(status?.defaultSwimlaneId, status?.swimlanes).map(
        ({ path }) => path,
      ),
    [status?.defaultSwimlaneId, status?.swimlanes],
  );
}

function RootComponent() {
  const { startRealtime, apiClient } = Route.useRouteContext();
  useWhyDidYouRender?.("RootComponent", {});
  const { resolvedTheme } = useTheme();
  const shortcutStatus = useShortcutStatus(apiClient);
  const swimlanePaths = useSwimlanePaths(shortcutStatus);
  const lastSwimlanePath = useLastSwimlanePath(shortcutStatus?.swimlanes);
  const shell = useMemo(() => <AppShell />, []);

  useEffect(() => startRealtime(), [startRealtime]);

  useEffect(() => {
    if (import.meta.env.DEV) {
      void import("react-grab");
    }
  }, []);

  return (
    <RootDocument resolvedTheme={resolvedTheme}>
      <ShortcutsProvider overrides={shortcutStatus?.shortcuts}>
        <LastSwimlanePath.Provider value={lastSwimlanePath}>
          <RootShortcuts swimlanePaths={swimlanePaths} />
          {shell}
        </LastSwimlanePath.Provider>
      </ShortcutsProvider>
    </RootDocument>
  );
}

function RootDocument({
  children,
  resolvedTheme = "light",
}: {
  children: React.ReactNode;
  resolvedTheme?: "light" | "dark";
}) {
  useWhyDidYouRender?.("RootDocument", { children });
  return (
    <html
      lang="en"
      className={resolvedTheme === "dark" ? "dark" : ""}
      style={{ colorScheme: resolvedTheme }}
      suppressHydrationWarning
    >
      <head>
        <HeadContent />
      </head>
      <body>
        <Tooltip.Provider delay={300} closeDelay={0} timeout={400}>
          {children}
          <Toaster
            theme={resolvedTheme}
            duration={4000}
            toastOptions={{
              style: {
                background: "var(--background)",
                color: "var(--text)",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius)",
              },
            }}
          />
        </Tooltip.Provider>
        <Scripts />
      </body>
    </html>
  );
}
