import { createHash } from "node:crypto";
import {
  assertMediaContent,
  downloadContentFromMessage,
  type proto,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import type { ImageAttachment } from "../contracts/index.ts";

const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

type Media = proto.Message.IImageMessage | proto.Message.IDocumentMessage;

async function openImage(media: Media, type: "image" | "document") {
  const { mediaKey, directPath, url } = media;
  if (!mediaKey?.length) throw new Error("Missing WhatsApp image key");
  if (directPath) {
    if (!directPath.startsWith("/")) throw new Error("Invalid WhatsApp image path");
    return downloadContentFromMessage({ mediaKey, directPath }, type);
  }
  const source = url ? URL.parse(url) : null;
  if (source?.protocol !== "https:" || !source.hostname.endsWith(".whatsapp.net")) {
    throw new Error("Invalid WhatsApp image location");
  }
  return downloadContentFromMessage({ mediaKey, url: source.href }, type);
}

export async function downloadImage(
  message: WAMessage,
  media: Media,
  type: "image" | "document",
  refresh?: WASocket["updateMediaMessage"],
): Promise<ImageAttachment> {
  if (Number(media.fileLength) > MAX_IMAGE_BYTES) throw new Error("WhatsApp image exceeds 16 MiB");
  const mimeType = media.mimetype?.split(";")[0]?.trim().toLowerCase() || "image/jpeg";
  if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(mimeType))
    throw new Error("Unsupported WhatsApp image type");
  const stream = await openImage(media, type).catch(async (error) => {
    const status = error?.output?.statusCode ?? error?.status;
    if (!refresh || (status !== 404 && status !== 410))
      throw new Error("WhatsApp image download failed");
    const updated = await refresh(message);
    return openImage(assertMediaContent(updated.message), type);
  });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_IMAGE_BYTES) throw new Error("WhatsApp image exceeds 16 MiB");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  if (
    !size ||
    (media.fileSha256?.length &&
      !createHash("sha256").update(bytes).digest().equals(media.fileSha256))
  ) {
    throw new Error("Incomplete WhatsApp image");
  }
  return { data: bytes.toString("base64"), mimeType };
}
