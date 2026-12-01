/**
 * LLM port (ADR-0006). The voice agent only ever asks for one JSON object per turn.
 * Providers are swapped with LLM_PROVIDER=groq|cloudflare|gemini (default groq).
 */
export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}
export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  maxTokens?: number;
}
export interface LlmProvider {
  readonly name: string;
  complete(req: LlmRequest): Promise<string>;
}

async function postJson(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
) {
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`llm http ${res.status}`);
  return res.json() as Promise<Record<string, unknown>>;
}

export class GroqLlm implements LlmProvider {
  readonly name = 'groq';
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly timeoutMs: number,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}
  async complete(req: LlmRequest) {
    const body = await postJson(
      this.fetchFn,
      'https://api.groq.com/openai/v1/chat/completions',
      { authorization: `Bearer ${this.apiKey}` },
      {
        model: this.model,
        temperature: 0.3,
        max_tokens: req.maxTokens ?? 300,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: req.system }, ...req.messages],
      },
      this.timeoutMs,
    );
    const content = (body.choices as { message?: { content?: string } }[] | undefined)?.[0]?.message
      ?.content;
    if (typeof content !== 'string') throw new Error('llm: empty response');
    return content;
  }
}

export class CloudflareLlm implements LlmProvider {
  readonly name = 'cloudflare';
  constructor(
    private readonly accountId: string,
    private readonly token: string,
    private readonly model: string,
    private readonly timeoutMs: number,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}
  async complete(req: LlmRequest) {
    const body = await postJson(
      this.fetchFn,
      `https://api.cloudflare.com/client/v4/accounts/${this.accountId}/ai/run/${this.model}`,
      { authorization: `Bearer ${this.token}` },
      {
        max_tokens: req.maxTokens ?? 300,
        messages: [{ role: 'system', content: req.system }, ...req.messages],
      },
      this.timeoutMs,
    );
    const r = (body.result as { response?: unknown } | undefined)?.response;
    if (typeof r === 'string') return r;
    if (r && typeof r === 'object') return JSON.stringify(r);
    throw new Error('llm: empty response');
  }
}

export class GeminiLlm implements LlmProvider {
  readonly name = 'gemini';
  constructor(
    private readonly apiKey: string,
    private readonly model: string,
    private readonly timeoutMs: number,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}
  async complete(req: LlmRequest) {
    const body = await postJson(
      this.fetchFn,
      `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent`,
      { 'x-goog-api-key': this.apiKey },
      {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: req.messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.3,
          maxOutputTokens: req.maxTokens ?? 300,
        },
      },
      this.timeoutMs,
    );
    const text = (
      body.candidates as { content?: { parts?: { text?: string }[] } }[] | undefined
    )?.[0]?.content?.parts?.[0]?.text;
    if (typeof text !== 'string') throw new Error('llm: empty response');
    return text;
  }
}

/**
 * Scripted model for tests, and the deterministic fallback agent when no API key
 * is configured (demo still works end to end, ADR-0025). When the script runs out
 * it answers with simple, safe heuristics.
 */
export class FakeLlm implements LlmProvider {
  readonly name = 'fake';
  readonly prompts: LlmRequest[] = [];
  constructor(private readonly script: (string | Error)[] = []) {}
  async complete(req: LlmRequest) {
    this.prompts.push(req);
    const next = this.script.shift();
    if (next instanceof Error) throw next;
    if (next !== undefined) return next;
    const last = (req.messages.at(-1)?.content ?? '').toLowerCase();
    if (/\b(yes|yeah|sure|ok|okay|please|send)\b/.test(last)) {
      return JSON.stringify({
        reply: "Great, I'll text you a secure link to complete your order. Thanks, goodbye!",
        action: 'send_link',
        outcome: 'will_complete',
      });
    }
    if (/\b(no|not interested|nope)\b/.test(last)) {
      return JSON.stringify({
        reply: 'No problem at all. Thanks for your time, goodbye!',
        action: 'end',
        outcome: 'not_interested',
      });
    }
    if (/\b(discount|cheaper|price|expensive|deal)\b/.test(last)) {
      return JSON.stringify({
        reply: "I can text you a one-time discount code for your cart. I'll send it now. Goodbye!",
        action: 'send_discount',
        outcome: 'will_complete',
      });
    }
    return JSON.stringify({
      reply: 'Would you like me to text you a secure link so you can finish your order?',
      action: 'continue',
    });
  }
}

export interface LlmEnv {
  LLM_PROVIDER: 'groq' | 'cloudflare' | 'gemini';
  LLM_MODEL?: string;
  LLM_TIMEOUT_MS?: number;
  GROQ_API_KEY?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  CLOUDFLARE_API_TOKEN?: string;
  GEMINI_API_KEY?: string;
}

// Defaults are env-overridable (LLM_MODEL); verify current model ids at deploy.
const DEFAULT_MODELS = {
  groq: 'llama-3.3-70b-versatile',
  cloudflare: '@cf/meta/llama-3.1-8b-instruct',
  gemini: 'gemini-2.0-flash',
};

export function createLlmProvider(env: LlmEnv): LlmProvider {
  const timeout = env.LLM_TIMEOUT_MS ?? 6000;
  const model = env.LLM_MODEL || DEFAULT_MODELS[env.LLM_PROVIDER];
  switch (env.LLM_PROVIDER) {
    case 'gemini':
      return env.GEMINI_API_KEY ? new GeminiLlm(env.GEMINI_API_KEY, model, timeout) : new FakeLlm();
    case 'cloudflare':
      return env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN
        ? new CloudflareLlm(env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_API_TOKEN, model, timeout)
        : new FakeLlm();
    default:
      return env.GROQ_API_KEY ? new GroqLlm(env.GROQ_API_KEY, model, timeout) : new FakeLlm();
  }
}
