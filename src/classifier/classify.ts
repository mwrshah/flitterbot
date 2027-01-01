import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { BlackboardDatabase } from "../blackboard/db.ts";
import {
  getRecentConversationBySwimlane,
  getRecentDefaultConversation,
} from "../blackboard/query-messages.ts";
import {
  getLatestSwimlaneCreatedAt,
  listOpenOrchestratorSwimlanes,
} from "../blackboard/swimlanes.ts";
import type { FlitterbotConfig } from "../config/schema.ts";
import type { ImageAttachment, SwimlaneRow } from "../contracts/index.ts";
import { buildClassificationPrompts } from "../prompts/classifier.ts";
import { inferClassifierJson } from "./inference.ts";

const DEFAULT_AGENT_PATTERNS = [
  /^\s*\/new-swimlane\b/i,
  /^\s*(new|create|launch|start|open)\s+swimlane/i,
  /^\s*help me do\b/i,
];

function shouldShortCircuitToDefault(message: string): boolean {
  return DEFAULT_AGENT_PATTERNS.some((p) => p.test(message));
}

function indent(text: string, pad = "    "): string {
  return text
    .split("\n")
    .map((line) => `${pad}${line}`)
    .join("\n");
}

function logClassifierPrompt(prompts: { systemPrompt: string; userPrompt: string }): void {
  const bar = "━".repeat(72);
  console.log(
    [
      `\n┏${bar}`,
      `┃ [router] CLASSIFIER PROMPT`,
      `┣${bar}`,
      `┃ SYSTEM PROMPT:`,
      indent(prompts.systemPrompt),
      `┣${bar}`,
      `┃ USER PROMPT (what the classifier was fed):`,
      indent(prompts.userPrompt),
      `┗${bar}\n`,
    ].join("\n"),
  );
}

function logClassifierResult(result: ClassifyResult, matched: SwimlaneRow | null): void {
  const bar = "━".repeat(72);
  const outcome = matched
    ? `MATCHED → swimlane_name="${matched.name}" swimlane_id=${matched.id}`
    : result.swimlane_id
      ? `NO MATCH → model returned unknown swimlane_id=${result.swimlane_id}`
      : `NO MATCH → routing to default agent (swimlane_id=null)`;
  console.log(
    [`\n┏${bar}`, `┃ [router] CLASSIFIER RESULT`, `┣${bar}`, `┃ ${outcome}`, `┗${bar}\n`].join(
      "\n",
    ),
  );
}

export type ClassifyResult = {
  swimlane_id: string | null;
};

export type ClassificationResult = {
  swimlane: SwimlaneRow | null;
  action: "matched" | "none";
};

export async function classifyMessage(
  message: string,
  db: BlackboardDatabase,
  modelRuntime: ModelRuntime,
  config: FlitterbotConfig,
  defaultSwimlaneId?: string,
  images?: ImageAttachment[],
  isReply = false,
): Promise<ClassificationResult> {
  if (shouldShortCircuitToDefault(message)) {
    console.log("[router] short-circuit to default agent: %s", message.slice(0, 120));
    return { swimlane: null, action: "none" };
  }

  const swimlanes = listOpenOrchestratorSwimlanes(db);
  if (swimlanes.length === 0) {
    console.log("[router] short-circuit: no open swimlanes, routing to default");
    return { swimlane: null, action: "none" };
  }

  const recentConversation = getRecentConversationBySwimlane(db, 4);
  const defaultBoundary = getLatestSwimlaneCreatedAt(db);
  const defaultConversation = defaultSwimlaneId
    ? getRecentDefaultConversation(db, defaultSwimlaneId, 4, defaultBoundary)
    : [];
  const prompts = buildClassificationPrompts(
    isReply ? `<reply to WhatsApp message>\n${message}` : message,
    swimlanes,
    recentConversation,
    defaultConversation,
  );
  console.log(
    "[router] classifying: %d open swimlanes | message: %s",
    swimlanes.length,
    message.slice(0, 120),
  );
  logClassifierPrompt(prompts);
  let result: ClassifyResult;
  try {
    const inferred = await inferClassifierJson(modelRuntime, config, prompts, images);
    if (
      !inferred ||
      typeof inferred !== "object" ||
      Array.isArray(inferred) ||
      !("swimlane_id" in inferred) ||
      (inferred.swimlane_id !== null && typeof inferred.swimlane_id !== "string")
    ) {
      throw new Error(`Invalid router response: ${JSON.stringify(inferred)}`);
    }
    result = { swimlane_id: inferred.swimlane_id };
  } catch (error) {
    console.error(
      `[router] classification failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { swimlane: null, action: "none" };
  }

  const matched = result.swimlane_id
    ? (swimlanes.find((swimlane) => swimlane.id === result.swimlane_id) ?? null)
    : null;
  logClassifierResult(result, matched);
  if (matched) {
    return { swimlane: matched, action: "matched" };
  }

  return { swimlane: null, action: "none" };
}
