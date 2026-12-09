import type { GeminiFunctionResponse, GeminiInlineData } from "../types";
import type { McpContent, ToolResultPayload } from "./loopback-mcp";

export function isToolResponseError(response: unknown): boolean {
  if (typeof response !== "object" || response === null || Array.isArray(response)) return false;
  const obj = response as Record<string, unknown>;
  return obj.is_error === true || obj.isError === true ||
    (typeof obj.error === "string" && obj.error.trim().length > 0 &&
      obj.output === undefined && obj.result === undefined && obj.content === undefined);
}

/** Validate the transport envelope, not the decoded image file format. */
export function isToolImageData(value: unknown): value is GeminiInlineData {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const { mimeType, data } = value as Record<string, unknown>;
  if (typeof mimeType !== "string" || !/^image\/[a-z0-9][a-z0-9.+_-]*$/i.test(mimeType) || typeof data !== "string") {
    return false;
  }
  const compact = data.replace(/\s/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return false;
  return compact.includes("=") ? compact.length % 4 === 0 : compact.length % 4 !== 1;
}

export function functionResponseToToolResult(
  callId: string,
  fnResponse: Pick<GeminiFunctionResponse, "response" | "parts">,
  extraInstruction?: string,
): ToolResultPayload {
  const response = fnResponse.response ?? {};
  const instruction = extraInstruction?.trim();
  const payload: ToolResultPayload = {
    callId,
    response: instruction ? { ...response, agyAttachmentReadInstructions: instruction } : response,
    ...(isToolResponseError(response) ? { isError: true } : {}),
  };
  if (Array.isArray(fnResponse.parts) && fnResponse.parts.length > 0) {
    const content: McpContent[] = [];
    const partText: string[] = [];
    for (const part of fnResponse.parts) {
      if (!part || typeof part !== "object") continue;
      if ("text" in part && typeof part.text === "string") {
        content.push({ type: "text", text: part.text });
        partText.push(part.text);
      } else if ("inlineData" in part && isToolImageData(part.inlineData)) {
        const { data, mimeType } = part.inlineData;
        content.push({ type: "image", data, mimeType });
      }
    }
    // OpenAI/Anthropic adapters mirror part text under response.content.
    // Other fields (including metadata alongside the mirror) still belong in MCP content.
    const mirroredText = partText.join("\n");
    const hasAdditionalResponse = Object.entries(response).some(([key, value]) =>
      key !== "agyAttachmentReadInstructions" && !(key === "content" && value === mirroredText));
    if (hasAdditionalResponse) content.push({ type: "text", text: JSON.stringify(response) });
    if (content.length) {
      if (instruction) content.push({ type: "text", text: instruction });
      payload.content = content;
    }
  }
  return payload;
}
