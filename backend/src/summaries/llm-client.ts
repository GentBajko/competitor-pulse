// OpenAI-compatible chat completions client: works with the mock LLM and OpenRouter (or any
// compatible provider) by changing LLM_BASE_URL, LLM_API_KEY and LLM_MODEL. Its answer is
// validated here; it never throws, it classifies.
import { z } from 'zod';
import type { SummaryPrompt } from './prompt.ts';

export type LlmResult =
  | { kind: 'ok'; text: string }
  /** The model answered, but not with something we can show. Retrying won't help. */
  | { kind: 'unusable'; detail: string }
  | { kind: 'error'; retryable: boolean; detail: string };

export type LlmClientOptions = {
  baseUrl: string;
  apiKey: string | undefined;
  model: string;
  timeoutMs: number;
};

export const MAX_SUMMARY_CHARS = 600;

const ProviderError = z.object({
  code: z.union([z.number(), z.string()]).optional(),
  message: z.string().optional(),
});
const Completion = z.object({
  // OpenRouter can report errors during generation inside a 200, at the top level or per choice.
  error: ProviderError.optional(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable().optional() }).optional(),
        finish_reason: z.string().nullable().optional(),
        error: ProviderError.optional(),
      }),
    )
    .optional(),
});

const retryableStatus = (status: number): boolean =>
  status === 408 || status === 429 || status >= 500;

function providerError(error: z.infer<typeof ProviderError>): LlmResult {
  const code = Number(error.code);
  return {
    kind: 'error',
    retryable: Number.isNaN(code) || retryableStatus(code),
    detail: `provider error ${error.code ?? ''}${error.message ? `: ${error.message}` : ''}`.trim(),
  };
}

function cleanAnswer(raw: string): string {
  return raw
    .trim()
    .replace(/^["'“]+|["'”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function createLlmClient(options: LlmClientOptions) {
  const url = `${options.baseUrl}/chat/completions`;

  /** `signal` interrupts the call (shutdown); the result is then a retryable error. */
  async function summarize(prompt: SummaryPrompt, signal?: AbortSignal): Promise<LlmResult> {
    let response: Response;
    let raw: string;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: options.model,
          messages: prompt.messages,
          max_tokens: 200,
          temperature: 0.2,
        }),
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)])
          : AbortSignal.timeout(options.timeoutMs),
      });
      raw = await response.text();
    } catch (error) {
      if (signal?.aborted)
        return { kind: 'error', retryable: true, detail: 'interrupted by shutdown' };
      if (error instanceof Error && error.name === 'TimeoutError') {
        return { kind: 'error', retryable: true, detail: 'timeout' };
      }
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      return {
        kind: 'error',
        retryable: true,
        detail: cause instanceof Error ? cause.message : String(cause),
      };
    }

    if (response.status !== 200) {
      return {
        kind: 'error',
        retryable: retryableStatus(response.status),
        detail: `HTTP ${response.status}`,
      };
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return { kind: 'unusable', detail: 'response is not JSON' };
    }
    const parsed = Completion.safeParse(json);
    if (!parsed.success) return { kind: 'unusable', detail: 'unexpected response shape' };
    const { error, choices } = parsed.data;
    if (error) return providerError(error);
    const choice = choices?.[0];
    if (!choice) return { kind: 'unusable', detail: 'unexpected response shape: no choices' };
    if (choice.error) return providerError(choice.error);
    if (choice.finish_reason === 'error') return providerError({});
    if (choice.finish_reason === 'length')
      return { kind: 'unusable', detail: 'answer was cut off' };

    const text = cleanAnswer(choice.message?.content ?? '');
    if (text === '') return { kind: 'unusable', detail: 'empty answer' };
    if (text.length > MAX_SUMMARY_CHARS) return { kind: 'unusable', detail: 'answer too long' };
    if (!/\p{L}{2,}/u.test(text)) return { kind: 'unusable', detail: 'answer has no words' };
    return { kind: 'ok', text };
  }

  return { summarize };
}

export type LlmClient = ReturnType<typeof createLlmClient>;
