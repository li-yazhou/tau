import {
  IMAGE_MIME_TYPES,
  type ImageBlock,
  type ImageMimeType,
  type UserInputBlock,
} from "@tau/ai";
import type { AgentPrompt, ApprovalOutcome } from "@tau/core";

export type AcpToolKind = "read" | "edit" | "search" | "fetch" | "execute" | "other";

export function mapToolKind(toolName: string): AcpToolKind {
  switch (toolName) {
    case "read":
    case "glob":
    case "grep":
    case "load_skill":
    case "delegate_explore":
      return "read";
    case "write":
    case "edit":
      return "edit";
    case "web_search":
      return "search";
    case "web_fetch":
      return "fetch";
    case "bash":
      return "execute";
    default:
      return "other";
  }
}

export function formatToolTitle(toolName: string, input: Record<string, unknown>): string {
  const pathVal = typeof input["path"] === "string" ? input["path"] : undefined;
  const nameVal = typeof input["name"] === "string" ? input["name"] : undefined;
  const patternVal = typeof input["pattern"] === "string" ? input["pattern"] : undefined;
  const taskVal = typeof input["task"] === "string" ? input["task"] : undefined;
  const cmdVal = typeof input["command"] === "string" ? input["command"] : undefined;
  const queryVal = typeof input["query"] === "string" ? input["query"] : undefined;
  const urlVal = typeof input["url"] === "string" ? input["url"] : undefined;

  if (toolName === "load_skill" && nameVal) {
    return `${toolName} ${nameVal}`;
  }
  if ((toolName === "glob" || toolName === "grep") && patternVal) {
    const suffix = pathVal ? ` in ${pathVal}` : "";
    return `${toolName} "${patternVal.slice(0, 60)}"${suffix}`;
  }
  if (toolName === "delegate_explore" && taskVal) {
    const compact = taskVal.replace(/\s+/g, " ").trim();
    return compact.length > 72 ? `${toolName}: ${compact.slice(0, 72)}...` : `${toolName}: ${compact}`;
  }
  if (pathVal) {
    return `${toolName} ${pathVal}`;
  }
  if (queryVal) {
    const compact = queryVal.replace(/\s+/g, " ").trim();
    return compact.length > 72 ? `${toolName}: ${compact.slice(0, 72)}...` : `${toolName}: ${compact}`;
  }
  if (urlVal) {
    return `${toolName} ${urlVal.slice(0, 80)}`;
  }
  if (cmdVal) {
    const compact = cmdVal.replace(/\s+/g, " ").trim();
    return compact.length > 72 ? `${toolName}: ${compact.slice(0, 72)}...` : `${toolName}: ${compact}`;
  }
  return toolName;
}

export function extractPromptInput(rawPrompt: unknown): {
  readonly prompt: AgentPrompt | null;
  readonly plainText: string;
} {
  if (typeof rawPrompt === "string") {
    const trimmed = rawPrompt.trim();
    return { prompt: trimmed.length > 0 ? trimmed : null, plainText: trimmed };
  }
  if (!Array.isArray(rawPrompt)) {
    return { prompt: null, plainText: "" };
  }

  const textParts: string[] = [];
  const images: ImageBlock[] = [];

  for (const item of rawPrompt) {
    if (typeof item === "string") {
      textParts.push(item);
      continue;
    }
    if (item === null || typeof item !== "object") {
      continue;
    }
    const block = item as Record<string, unknown>;
    if (block["type"] === "text" && typeof block["text"] === "string") {
      textParts.push(block["text"]);
    } else if (
      block["type"] === "image" &&
      typeof block["data"] === "string" &&
      block["data"].trim().length > 0
    ) {
      const rawMime =
        typeof block["mimeType"] === "string" ? block["mimeType"].trim().toLowerCase() : "";
      const normalizedMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
      const mimeType: ImageMimeType = (IMAGE_MIME_TYPES as readonly string[]).includes(
        normalizedMime
      )
        ? (normalizedMime as ImageMimeType)
        : "image/png";
      images.push({
        type: "image",
        mimeType,
        data: block["data"].trim(),
      });
    } else if (block["type"] === "resource" && block["resource"] && typeof block["resource"] === "object") {
      const res = block["resource"] as Record<string, unknown>;
      const uri = typeof res["uri"] === "string" ? res["uri"] : "resource";
      if (typeof res["text"] === "string") {
        textParts.push(`[Context: ${uri}]\n${res["text"]}`);
      }
    } else if (block["type"] === "resource_link" && typeof block["uri"] === "string") {
      const label = typeof block["name"] === "string" ? block["name"] : block["uri"];
      textParts.push(`[Resource: ${label} (${block["uri"]})]`);
    }
  }

  const plainText = textParts.join("\n\n").trim();
  if (!plainText && images.length === 0) {
    return { prompt: null, plainText: "" };
  }
  if (images.length === 0) {
    return { prompt: plainText, plainText };
  }

  const blocks: UserInputBlock[] = [];
  if (plainText) {
    blocks.push({ type: "text", text: plainText });
  }
  blocks.push(...images);
  return { prompt: blocks, plainText };
}

export function parsePermissionOutcome(result: unknown): ApprovalOutcome {
  if (result === null || typeof result !== "object") {
    return "deny";
  }
  const obj = result as Record<string, unknown>;
  const outcome = obj["outcome"];
  if (outcome === null || typeof outcome !== "object") {
    return "deny";
  }
  const outcomeObj = outcome as Record<string, unknown>;
  if (outcomeObj["outcome"] !== "selected") {
    return "deny";
  }
  const optionId = outcomeObj["optionId"];
  if (optionId === "allow_once") {
    return "allow_once";
  }
  if (optionId === "allow_always") {
    return "allow_session";
  }
  return "deny";
}
