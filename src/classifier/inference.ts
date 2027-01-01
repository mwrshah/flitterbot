import { getSupportedThinkingLevels, type UserMessage } from "@earendil-works/pi-ai";
import { type ModelRuntime, resizeImage } from "@earendil-works/pi-coding-agent";
import { resolveModelEntry } from "../config/models.ts";
import type { FlitterbotConfig } from "../config/schema.ts";
import type { ImageAttachment } from "../contracts/index.ts";
import type { ClassifierPrompts } from "../prompts/classifier.ts";

export async function inferClassifierJson(
  modelRuntime: ModelRuntime,
  config: FlitterbotConfig,
  prompts: ClassifierPrompts,
  images?: ImageAttachment[],
): Promise<unknown> {
  const modelEntry = resolveModelEntry(config);
  const model = modelRuntime.getModel(modelEntry.provider, modelEntry.modelId);
  if (!model) {
    throw new Error(
      `Unable to resolve Pi model: provider=${modelEntry.provider} modelId=${modelEntry.modelId}`,
    );
  }

  let content: UserMessage["content"] = prompts.userPrompt;
  if (images?.length) {
    if (model.input.includes("image")) {
      content = [{ type: "text", text: prompts.userPrompt }];
      for (const image of images) {
        const resized = await resizeImage(
          Buffer.from(image.data, "base64"),
          image.mimeType,
          model.inputLimits?.images?.resize,
        );
        const { data, mimeType } = resized ?? image;
        content.push({ type: "image", data, mimeType });
      }
    } else {
      content += "\n<image received>";
    }
  }
  const reasoning = getSupportedThinkingLevels(model).find((level) => level !== "off");
  const response = await modelRuntime.completeSimple(
    model,
    {
      systemPrompt: prompts.systemPrompt,
      messages: [{ role: "user", content, timestamp: Date.now() }],
    },
    reasoning ? { reasoning } : undefined,
  );

  if (response.errorMessage) {
    throw new Error(`Classifier inference failed: ${response.errorMessage}`);
  }
  if (response.stopReason !== "stop") {
    throw new Error(`Classifier inference stopped with reason: ${response.stopReason}`);
  }

  const text = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  if (!text) {
    throw new Error("Classifier inference returned no text");
  }

  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new Error(
      `Classifier inference returned malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
