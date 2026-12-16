import type { ClassifierPrompts } from "./classifier.ts";

export const CONTEXT_RELEVANCE_SYSTEM_PROMPT = `You are a context-relevance classifier for a software development assistant.

A new swimlane is being created. Decide which recent user messages from the default agent are directly relevant context for that swimlane.

Rules:
1. Return a JSON object with a single field "relevant" — an array of booleans, one per message, in the same order.
2. A message is relevant if it discusses the same task/topic as the swimlane purpose.
3. The message tagged "CURRENT" triggered swimlane creation and MUST be marked true.
4. Unrelated messages, greetings, questions about other topics, and status checks for other work should be false.
5. Be conservative, but when the current message is ambiguous and prior messages carry the actual task context, include those prior messages.
6. Omit vague user messages that do not map directly to the current swimlane's purpose in a 1:1 way, including context that might be relevant to other swimlanes (for example: "create multiple swimlanes to work on...", "launch investigations into x, y and z").
7. Do not include a message merely because it mentions swimlanes or swimlane creation; include it only when its content belongs in this specific new swimlane's initial context.

Respond with ONLY a JSON object. No other text.`;

export function buildContextRelevancePrompts(
  messages: { content: string; created_at: string }[],
  swimlaneName: string,
  agentContext?: string,
): ClassifierPrompts {
  const lastIdx = messages.length - 1;
  const numberedMessages = messages
    .map((m, i) => {
      const tag = i === lastIdx ? `[Message ${i + 1} — CURRENT]` : `[Message ${i + 1}]`;
      return `${tag} (${m.created_at})\n${m.content}`;
    })
    .join("\n\n");

  const purposeBlob = agentContext?.trim() ? `## Swimlane Purpose\n${agentContext.trim()}\n\n` : "";

  return {
    systemPrompt: CONTEXT_RELEVANCE_SYSTEM_PROMPT,
    userPrompt: `A new swimlane is being created called "${swimlaneName}".

${purposeBlob}## Messages
Below are recent user messages to the default agent before the swimlane existed. Choose only the user messages that should be included in the new swimlane's initial prompt.

${numberedMessages}

## Response format
{"relevant": [false, true, true]}`,
  };
}
