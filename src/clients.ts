import type { Platform } from './core/activity.ts';

/**
 * Where a client behaves differently from what the protocol describes, and the
 * server has to meet it halfway. Each entry was observed with the real client.
 */
export interface ClientQuirks {
  /**
   * Report an expected tool failure (wrong path, missing file, refused
   * operation) as an ordinary result instead of marking it `isError`.
   *
   * ChatGPT turns a result marked `isError` into an exception, and when the
   * call was one of several made in parallel it discards the results of the
   * others too. A model reading three files at once would lose all three
   * because one of them does not exist. The failure is still unmistakable in
   * the result: `ok: false`, the error code, and the same text.
   */
  failuresAsResults: boolean;
  /**
   * Images in a tool result never reach the model. ChatGPT's connectors and
   * Gemini's both drop image content (2026-12: each model saw only the text
   * and structured result of view_image and of a screenshot; developers report
   * the same for ChatGPT on OpenAI's forum). Images are still sent, in case
   * that changes; the text says the model will not see them, so it works from
   * the text instead of guessing.
   */
  imagesDropped: boolean;
}

export function quirksOf(userAgent: string | null): ClientQuirks {
  const chatgpt = /^openai-mcp\//i.test(userAgent ?? '');
  // Gemini's connector sends the user agent `Google`.
  const gemini = /^google\b/i.test(userAgent ?? '');
  return {
    failuresAsResults: chatgpt,
    imagesDropped: chatgpt || gemini,
  };
}

/**
 * Which product a caller is. ChatGPT registers as `ChatGPT` and sends
 * `openai-mcp/…`; Gemini registers as `Google` and sends `Google`.
 */
export function platformOf(name: string | null, userAgent: string | null, authenticated: boolean): Platform {
  const text = `${name ?? ''} ${userAgent ?? ''}`.toLowerCase();
  if (/chatgpt|openai/.test(text)) return 'chatgpt';
  if (/gemini|google/.test(text)) return 'gemini';
  if (/claude|anthropic/.test(text)) return 'claude';
  return authenticated ? 'other' : 'local';
}
