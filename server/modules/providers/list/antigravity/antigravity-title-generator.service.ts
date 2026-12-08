import { antigravityGateway } from '@/modules/providers/list/antigravity/antigravity-gateway.service.js';
import { readAntigravityCredentials } from '@/modules/providers/list/antigravity/antigravity-settings.service.js';
import {
  SESSION_TITLE_INSTRUCTIONS, SESSION_TITLE_SCHEMA, parseSessionTitle, readBoundedJsonResponse, readObjectRecord,
} from '@/shared/index.js';
import type { AnyRecord } from '@/shared/index.js';

const MAX_MESSAGE_CHARACTERS = 4_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';

type TitleInput = {
  message: string;
  model: string;
  signal: AbortSignal;
};

type TitleGeneratorDependencies = {
  fetch?: typeof fetch;
  gateway?: Pick<typeof antigravityGateway, 'isManaged' | 'chatCompletionsRequest'>;
  readCredentials?: typeof readAntigravityCredentials;
};

function unwrapJsonFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

function completionTitle(response: AnyRecord | null): string | null {
  if (!Array.isArray(response?.choices) || response.choices.length === 0) return null;
  const choice = readObjectRecord(response.choices[0]);
  // A truncated, refused or tool-calling reply is a miss, not a partial title.
  if (!choice || choice.finish_reason !== 'stop') return null;
  const message = readObjectRecord(choice.message);
  if (!message || message.role !== 'assistant' || message.refusal) return null;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return null;
  let text: string;
  if (typeof message.content === 'string') {
    text = message.content;
  } else if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const rawPart of message.content) {
      const part = readObjectRecord(rawPart);
      if (part?.type !== 'text' || typeof part.text !== 'string') return null;
      parts.push(part.text);
    }
    text = parts.join('');
  } else {
    return null;
  }
  return parseSessionTitle(unwrapJsonFence(text));
}

function geminiTitle(response: AnyRecord | null): string | null {
  if (!Array.isArray(response?.candidates) || response.candidates.length === 0) return null;
  const candidate = readObjectRecord(response.candidates[0]);
  if (!candidate || candidate.finishReason !== 'STOP') return null;
  const content = readObjectRecord(candidate.content);
  if (!content || !Array.isArray(content.parts)) return null;
  const texts: string[] = [];
  for (const rawPart of content.parts) {
    const part = readObjectRecord(rawPart);
    if (!part) return null;
    if (part.thought === true) continue;
    if (part.functionCall || typeof part.text !== 'string') return null;
    texts.push(part.text);
  }
  return parseSessionTitle(unwrapJsonFence(texts.join('')));
}

function directGeminiRequest(
  model: string,
  credentials: ReturnType<typeof readAntigravityCredentials>,
): { url: string; headers: Record<string, string> } | null {
  if (credentials.vertex || !credentials.apiKey) return null;
  let url: URL;
  try { url = new URL(credentials.baseUrl || DEFAULT_GEMINI_BASE_URL); } catch { return null; }
  if (url.username || url.password || url.hash || url.search
    || (url.protocol !== 'https:' && !(url.protocol === 'http:'
      && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) return null;
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  return {
    url: url.toString(),
    headers: { 'x-goog-api-key': credentials.apiKey },
  };
}

/**
 * Used by Antigravity's background naming service and its offline HTTP tests.
 * On managed nodes, one bounded, tool-free Chat Completions request goes to the
 * managed Codey gateway with its validated key (never reading ambient Google
 * credentials). On unmanaged nodes with a Gemini API key, one direct
 * `generateContent` request is sent instead; Vertex/OAuth installs and invalid
 * output are a best-effort miss.
 */
export async function generateAntigravitySessionTitle(
  input: TitleInput,
  dependencies: TitleGeneratorDependencies = {},
): Promise<string | null> {
  const model = input.model.trim();
  const message = input.message.trim().slice(0, MAX_MESSAGE_CHARACTERS);
  if (!model || !message) return null;

  const gateway = dependencies.gateway ?? antigravityGateway;
  const fetcher = dependencies.fetch ?? fetch;

  if (gateway.isManaged()) {
    const request = gateway.chatCompletionsRequest();
    if (!request) return null;
    input.signal.throwIfAborted();
    const response = await fetcher(request.url, {
      method: 'POST', redirect: 'error', signal: input.signal,
      headers: { ...request.headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: SESSION_TITLE_INSTRUCTIONS },
          { role: 'user', content: message },
        ],
        max_tokens: 512, stream: false,
        reasoning_effort: 'low',
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'conversation_title', strict: true, schema: SESSION_TITLE_SCHEMA,
          },
        },
      }),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return null;
    }
    const result = await readBoundedJsonResponse(response, MAX_RESPONSE_BYTES);
    input.signal.throwIfAborted();
    return completionTitle(result);
  }

  const credentials = (dependencies.readCredentials ?? readAntigravityCredentials)();
  const request = directGeminiRequest(model, credentials);
  if (!request) return null;
  input.signal.throwIfAborted();
  const response = await fetcher(request.url, {
    method: 'POST', redirect: 'error', signal: input.signal,
    headers: { ...request.headers, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SESSION_TITLE_INSTRUCTIONS }] },
      contents: [{ role: 'user', parts: [{ text: message }] }],
      generationConfig: {
        maxOutputTokens: 512,
        responseMimeType: 'application/json',
      },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const result = await readBoundedJsonResponse(response, MAX_RESPONSE_BYTES);
  input.signal.throwIfAborted();
  return geminiTitle(result);
}
