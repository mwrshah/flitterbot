import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createBashToolDefinition,
  createGrepToolDefinition,
  createLocalBashOperations,
  type SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../config/load-config.ts";
import { resolveModelEntry, resolveModelEntryId } from "../config/models.ts";
import type { SwimlaneType } from "../contracts/blackboard.ts";
import { createPiModelRuntime } from "../pi-auth.ts";
import type { OrchestratorContext } from "../prompts/index.ts";
import { buildDefaultAgentPrompt, buildOrchestratorPrompt } from "../prompts/index.ts";
import { createFlitterbotExtension, type FlitterbotTool } from "./flitterbot-extension.ts";
import { readPiSessionHeaderId } from "./session-file.ts";

type OrchestratorInput = Omit<OrchestratorContext, "cwd">;

const HOME = os.homedir();
const GREP_DEFAULT_LIMIT = 300;
const BASH_DEFAULT_TIMEOUT_SECONDS = 40 * 60;

process.env.PI_CACHE_RETENTION = "long";

type CreateFlitterbotAgentOptions = {
  customTools: FlitterbotTool[];
  type: SwimlaneType;
  orchestratorContext?: OrchestratorInput;
  resume: boolean;
  cwd: string;
  sessionManager: SessionManager;
};

export async function createFlitterbotAgent(options: CreateFlitterbotAgentOptions) {
  const { customTools, type, orchestratorContext, sessionManager, cwd: workingDir } = options;
  const initialConfig = await loadConfig();
  const expectedId = sessionManager.getSessionId();
  const expectedFile = sessionManager.getSessionFile();
  const agentDir = initialConfig.piAgentDir;
  let resourceMessages: string[] = [];

  const runtimeFactory: CreateAgentSessionRuntimeFactory = async (factoryOpts) => {
    const config = await loadConfig();
    const modelRuntime = await createPiModelRuntime(config.controlSurfaceAgentDir);
    const settingsManager = SettingsManager.inMemory({
      compaction: { keepRecentTokens: 30_000 },
      defaultTools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
    });
    settingsManager.setTransport(config.piTransport);

    const additionalSkillPaths: string[] = [];
    resourceMessages = [];
    if (fs.existsSync(config.flitterbotSkillsDir)) {
      additionalSkillPaths.push(config.flitterbotSkillsDir);
    } else {
      resourceMessages.push(`bundled skills directory missing: ${config.flitterbotSkillsDir}`);
    }
    const builtInSkillPaths = [path.join(HOME, ".claude", "skills")];
    additionalSkillPaths.push(...builtInSkillPaths.filter((entry) => fs.existsSync(entry)));
    for (const entry of config.extraSkillPaths) {
      if (fs.existsSync(entry)) {
        additionalSkillPaths.push(entry);
      } else {
        resourceMessages.push(`extraSkillPaths: missing directory skipped: ${entry}`);
      }
    }

    const useConfiguredDefault =
      factoryOpts.sessionStartEvent?.reason === "new" ||
      (!options.resume && factoryOpts.sessionStartEvent === undefined);
    const modelEntry = useConfiguredDefault ? resolveModelEntry(config) : undefined;
    const model = modelEntry
      ? modelRuntime.getModel(modelEntry.provider, modelEntry.modelId)
      : undefined;
    if (modelEntry && !model) {
      throw new Error(
        `Unable to resolve Pi model: provider=${modelEntry.provider} modelId=${modelEntry.modelId} (entry id=${modelEntry.id}). ` +
          `Not in the built-in catalog or ~/.flitterbot/control-surface/agent/models.json.`,
      );
    }
    const effectiveThinkingLevel = modelEntry
      ? (modelEntry.thinkingLevel ?? config.defaultThinkingLevel)
      : undefined;
    const swimlaneId = factoryOpts.sessionManager.getSessionId();
    const profile = createSwimlaneProfile(type, orchestratorContext);
    const rolePrompt = profile.buildPrompt(swimlaneId, factoryOpts.cwd, config);

    const memory = readMemory(config.memoryPath);
    const shell = createLocalBashOperations();
    const bash = createBashToolDefinition(factoryOpts.cwd, {
      operations: {
        exec(command, cwd, options) {
          return shell.exec(command, cwd, {
            ...options,
            timeout: options.timeout ?? BASH_DEFAULT_TIMEOUT_SECONDS,
          });
        },
      },
    });
    bash.parameters = {
      ...bash.parameters,
      properties: {
        ...bash.parameters.properties,
        timeout: {
          ...bash.parameters.properties.timeout,
          description: `Timeout in seconds (default: ${BASH_DEFAULT_TIMEOUT_SECONDS})`,
        } as typeof bash.parameters.properties.timeout,
      },
    };

    const grep = createGrepToolDefinition(factoryOpts.cwd);
    grep.description = grep.description.replace(
      /truncated to \d+ matches/,
      `truncated to ${GREP_DEFAULT_LIMIT} matches`,
    );
    grep.parameters.properties.limit = {
      ...grep.parameters.properties.limit,
      description: `Maximum number of matches to return (default: ${GREP_DEFAULT_LIMIT})`,
    } as typeof grep.parameters.properties.limit;
    const grepWithHigherDefault: typeof grep = {
      ...grep,
      execute(id, params, signal, onUpdate, context) {
        return grep.execute(
          id,
          { ...params, limit: params.limit ?? GREP_DEFAULT_LIMIT },
          signal,
          onUpdate,
          context,
        );
      },
    };
    const services = await createAgentSessionServices({
      cwd: factoryOpts.cwd,
      agentDir: config.piAgentDir,
      settingsManager,
      modelRuntime,
      resourceLoaderOptions: {
        additionalSkillPaths,
        extensionFactories: [
          createFlitterbotExtension([
            ...customTools,
            bash as FlitterbotTool,
            grepWithHigherDefault as FlitterbotTool,
          ]),
        ],
        appendSystemPromptOverride: (base) => [rolePrompt, ...(memory ? [memory] : []), ...base],
      },
    });

    const result = await createAgentSessionFromServices({
      services,
      sessionManager: factoryOpts.sessionManager,
      sessionStartEvent: factoryOpts.sessionStartEvent,
      ...(model ? { model } : {}),
      ...(effectiveThinkingLevel ? { thinkingLevel: effectiveThinkingLevel } : {}),
    });

    return { ...result, services, diagnostics: services.diagnostics };
  };

  const runtime = await createAgentSessionRuntime(runtimeFactory, {
    cwd: workingDir,
    agentDir,
    sessionManager,
  });

  try {
    const bindExtensions = async (session: typeof runtime.session) => {
      await session.bindExtensions({ mode: "print" });
    };
    runtime.setRebindSession(bindExtensions);
    await bindExtensions(runtime.session);

    const resourceLoader = runtime.services.resourceLoader;
    const { skills, diagnostics: skillDiagnostics } = resourceLoader.getSkills();
    const { agentsFiles } = resourceLoader.getAgentsFiles();
    resourceMessages.push(
      skills.length > 0
        ? `loaded ${skills.length} skills: ${skills.map((skill) => skill.name).join(", ")}`
        : "no skills loaded",
      ...skillDiagnostics.flatMap((diagnostic) => {
        if (diagnostic.type === "collision" && diagnostic.collision) {
          return `skill name collision: "${diagnostic.collision.name}" — keeping ${diagnostic.collision.winnerPath}, ignoring ${diagnostic.collision.loserPath}`;
        }
        return diagnostic.type === "warning" || diagnostic.type === "error"
          ? `skill ${diagnostic.type}: ${diagnostic.message}${diagnostic.path ? ` (${diagnostic.path})` : ""}`
          : [];
      }),
      ...agentsFiles.map((file) => `loaded ${path.basename(file.path)} from ${file.path}`),
    );

    if (
      !expectedFile ||
      runtime.session.sessionId !== expectedId ||
      runtime.session.sessionFile !== expectedFile ||
      readPiSessionHeaderId(expectedFile) !== expectedId
    ) {
      throw new Error(`Pi session identity changed during initialization: ${expectedId}`);
    }
    const currentModel = runtime.session.model;
    if (!currentModel) {
      throw new Error("Pi session started without a resolved model");
    }
    return {
      runtime,
      modelInfo: {
        provider: currentModel.provider,
        id: currentModel.id,
        entryId: resolveModelEntryId(initialConfig, currentModel.provider, currentModel.id),
        thinkingLevel: runtime.session.thinkingLevel,
      },
      resourceMessages,
    };
  } catch (error) {
    try {
      await runtime.dispose();
    } catch {
      runtime.session.dispose();
    }
    throw error;
  }
}

export function createSwimlaneProfile(
  type: SwimlaneType,
  orchestratorContext?: OrchestratorInput,
): {
  type: SwimlaneType;
  requiresCreationContext: boolean;
  buildPrompt: (id: string, cwd: string, config: Awaited<ReturnType<typeof loadConfig>>) => string;
} {
  switch (type) {
    case "default":
      return {
        type,
        requiresCreationContext: false,
        buildPrompt: (id, _cwd, config) => buildDefaultAgentPrompt(id, config.projectsDir),
      };
    case "orchestrator": {
      const context = requireOrchestratorContext(orchestratorContext);
      return {
        type,
        requiresCreationContext: true,
        buildPrompt: (id, cwd, config) =>
          buildOrchestratorPrompt(
            { ...context, swimlaneId: id, cwd },
            { tmux: config.tmuxEnabled },
          ),
      };
    }
    default: {
      const unreachable: never = type;
      throw new Error(`Unsupported swimlane type: ${unreachable}`);
    }
  }
}

function readMemory(memoryPath: string): string {
  try {
    return fs.readFileSync(memoryPath, "utf8").trim();
  } catch (error) {
    throw new Error(
      `Unable to read Flitterbot memory at ${memoryPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function requireOrchestratorContext(context?: OrchestratorInput): OrchestratorInput {
  if (!context) throw new Error("orchestratorContext is required for orchestrator type");
  return context;
}
