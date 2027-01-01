import { createFileRoute, redirect } from "@tanstack/react-router";
import { statusQueryOptions } from "@/lib/queries";
import { getBestSwimlaneId } from "@/lib/swimlane-route-targets";

export const Route = createFileRoute("/")({
  loader: async ({ context }) => {
    const status = await context.queryClient
      .ensureQueryData(statusQueryOptions(context.apiClient))
      .catch(() => undefined);
    const id = status && getBestSwimlaneId(status);

    if (id) {
      throw redirect({ to: "/$id", params: { id } });
    }
    throw redirect({ to: "/surface" });
  },
});
