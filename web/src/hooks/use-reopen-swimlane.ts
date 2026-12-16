import { useMutation, useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { toast } from "sonner";
import type { SwimlaneRecoveryKind } from "@/lib/swimlane-recovery";

type ReopenSwimlaneVariables = {
  swimlaneId: string;
  recoveryKind: SwimlaneRecoveryKind;
};

export function useReopenSwimlane() {
  const rootApi = getRouteApi("__root__");
  const { apiClient } = rootApi.useRouteContext();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ swimlaneId }: ReopenSwimlaneVariables) => apiClient.reopenSwimlane(swimlaneId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["status"] });
    },
    onError: (error, { recoveryKind }) => {
      toast.error(
        `Failed to ${recoveryKind === "dead" ? "recover" : "reopen"}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    },
  });
}
