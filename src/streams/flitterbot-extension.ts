// Pi replays saved tool declarations on startup and tree navigation. Reapply the
// current role's managed tools so conversation history cannot disable them.
import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";

export type FlitterbotTool = ToolDefinition;

export function createFlitterbotExtension(
  builtinTools: readonly string[],
  customTools: FlitterbotTool[],
  log: (message: string) => void,
): ExtensionFactory {
  const managedNames = new Set(builtinTools);
  for (const tool of customTools) {
    if (
      tool.defaultActive !== false &&
      (!tool.exposure || tool.exposure === "direct" || tool.exposure === "model-only")
    ) {
      managedNames.add(tool.name);
    } else {
      managedNames.delete(tool.name);
    }
  }

  return (pi) => {
    for (const tool of customTools) pi.registerTool(tool);

    const restoreManagedTools = (sessionId: string, reason: string) => {
      const active = pi.getActiveTools();
      const missing = [...managedNames].filter((name) => !active.includes(name));
      if (missing.length === 0) return;

      pi.setActiveTools([...active, ...missing]);
      const updated = pi.getActiveTools();
      for (const [status, names] of [
        ["restored managed tools", missing.filter((name) => updated.includes(name))],
        ["managed tools still inactive", missing.filter((name) => !updated.includes(name))],
      ] as const) {
        if (names.length > 0)
          log(`pi-session ${sessionId} (${reason}): ${status}: ${names.join(", ")}`);
      }
    };

    pi.on("session_start", (event, ctx) =>
      restoreManagedTools(ctx.sessionManager.getSessionId(), event.reason),
    );
    pi.on("session_tree", (event, ctx) =>
      restoreManagedTools(ctx.sessionManager.getSessionId(), event.type),
    );
  };
}
