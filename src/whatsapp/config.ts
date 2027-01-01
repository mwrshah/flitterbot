import { chmodSync, mkdirSync } from "node:fs";
import type { JsonValue } from "../json-documents/store.ts";
import { getWhatsAppHome } from "./paths.ts";

export type WhatsAppConfig = {
  allowedJids: string[];
  pairingPhoneNumber?: string;
  typingDelayMs: number;
  daemonStartupTimeoutMs: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePhoneNumber(value: string): string {
  const normalized = value
    .trim()
    .replace(/^\+/, "")
    .replace(/[ ()-]/g, "");
  if (!/^[1-9]\d{6,14}$/.test(normalized)) throw new Error("Invalid WhatsApp phone number");
  return normalized;
}

export function toWhatsAppJid(value: string): string {
  const address = value.trim();
  if (!address.includes("@")) return `${normalizePhoneNumber(address)}@s.whatsapp.net`;
  if (
    /^[1-9]\d{6,14}@s\.whatsapp\.net$/.test(address) ||
    /^\d+@lid$/.test(address) ||
    /^\d+(?:-\d+)?@g\.us$/.test(address)
  )
    return address;
  throw new Error("Invalid WhatsApp identity");
}

export function isAuthorizedWhatsAppJid(config: WhatsAppConfig, jid: string): boolean {
  return (
    (config.pairingPhoneNumber !== undefined &&
      jid === `${config.pairingPhoneNumber}@s.whatsapp.net`) ||
    config.allowedJids.includes(jid)
  );
}

function readJids(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((jid) => typeof jid !== "string" || !jid.trim())) {
    throw new Error("Invalid WhatsApp allowedJids");
  }
  return value.map(toWhatsAppJid);
}

export function decodeWhatsAppConfig(input: unknown): WhatsAppConfig & Record<string, JsonValue> {
  if (!isRecord(input)) throw new Error("WhatsApp config must be a JSON object");
  const keys = ["allowedJids", "pairingPhoneNumber", "typingDelayMs", "daemonStartupTimeoutMs"];
  if (Object.keys(input).some((key) => !keys.includes(key)))
    throw new Error("Unknown WhatsApp config key");
  const { pairingPhoneNumber, typingDelayMs = 800, daemonStartupTimeoutMs = 8000 } = input;
  if (
    pairingPhoneNumber !== undefined &&
    (typeof pairingPhoneNumber !== "string" || !pairingPhoneNumber.trim())
  )
    throw new Error("Invalid WhatsApp pairingPhoneNumber");
  if (typeof typingDelayMs !== "number" || !Number.isInteger(typingDelayMs) || typingDelayMs <= 0)
    throw new Error("Invalid WhatsApp typingDelayMs");
  if (
    typeof daemonStartupTimeoutMs !== "number" ||
    !Number.isInteger(daemonStartupTimeoutMs) ||
    daemonStartupTimeoutMs <= 0
  )
    throw new Error("Invalid WhatsApp daemonStartupTimeoutMs");
  const jids = readJids(input.allowedJids === undefined ? [] : input.allowedJids);
  return {
    allowedJids: [...new Set(jids)],
    typingDelayMs,
    daemonStartupTimeoutMs,
    ...(pairingPhoneNumber ? { pairingPhoneNumber: normalizePhoneNumber(pairingPhoneNumber) } : {}),
  };
}

export function ensureWhatsAppHome(): string {
  const home = getWhatsAppHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  return home;
}

export function resolvePairingPhoneNumber(config: WhatsAppConfig): string {
  if (!config.pairingPhoneNumber)
    throw new Error(
      "Missing pairing phone number. Set pairingPhoneNumber in WhatsApp configuration.",
    );
  return config.pairingPhoneNumber;
}
