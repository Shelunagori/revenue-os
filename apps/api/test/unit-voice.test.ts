import { describe, expect, it } from 'vitest';
import {
  createLlmProvider,
  FakeLlm,
  GeminiLlm,
  GroqLlm,
  CloudflareLlm,
} from '../src/modules/llm/providers.js';
import { decideTurn, openingLine, type AgentContext } from '../src/modules/voice/agent.js';
import {
  detectSpokenIntent,
  maskCardNumbers,
  sanitizeReply,
} from '../src/modules/voice/guardrails.js';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function fakeFetch(responses: (Response | Error)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift();
    if (!r) throw new Error('no response');
    if (r instanceof Error) throw r;
    return r;
  }) as unknown as typeof fetch;
  return { fn, calls };
}
const req = { system: 'sys', messages: [{ role: 'user' as const, content: 'hi' }] };

describe('LLM providers (contract)', () => {
  it('groq: OpenAI-compatible chat completions, JSON mode, bearer key', async () => {
    const f = fakeFetch([json({ choices: [{ message: { content: '{"a":1}' } }] })]);
    expect(await new GroqLlm('gk', 'llama-x', 5000, f.fn).complete(req)).toBe('{"a":1}');
    expect(f.calls[0]!.url).toBe('https://api.groq.com/openai/v1/chat/completions');
    expect((f.calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer gk');
    const body = JSON.parse(String(f.calls[0]!.init.body));
    expect(body).toMatchObject({ model: 'llama-x', response_format: { type: 'json_object' } });
    expect(body.messages[0]).toEqual({ role: 'system', content: 'sys' });
  });

  it('cloudflare: Workers AI run endpoint with account id', async () => {
    const f = fakeFetch([json({ success: true, result: { response: '{"b":2}' } })]);
    expect(await new CloudflareLlm('acct', 'tok', '@cf/meta/x', 5000, f.fn).complete(req)).toBe(
      '{"b":2}',
    );
    expect(f.calls[0]!.url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/acct/ai/run/@cf/meta/x',
    );
  });

  it('gemini: generateContent with JSON mime type, key in header', async () => {
    const f = fakeFetch([json({ candidates: [{ content: { parts: [{ text: '{"c":3}' }] } }] })]);
    expect(await new GeminiLlm('gem', 'gemini-x', 5000, f.fn).complete(req)).toBe('{"c":3}');
    expect(f.calls[0]!.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-x:generateContent',
    );
    expect((f.calls[0]!.init.headers as Record<string, string>)['x-goog-api-key']).toBe('gem');
    const body = JSON.parse(String(f.calls[0]!.init.body));
    expect(body.generationConfig.responseMimeType).toBe('application/json');
    expect(body.systemInstruction.parts[0].text).toBe('sys');
  });

  it('throws on HTTP errors', async () => {
    await expect(
      new GroqLlm('k', 'm', 5000, fakeFetch([json({}, 429)]).fn).complete(req),
    ).rejects.toThrow(/429/);
  });

  it('factory picks by LLM_PROVIDER (default groq) and requires its key', () => {
    expect(createLlmProvider({ LLM_PROVIDER: 'groq', GROQ_API_KEY: 'x' } as never)).toBeInstanceOf(
      GroqLlm,
    );
    expect(
      createLlmProvider({ LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'x' } as never),
    ).toBeInstanceOf(GeminiLlm);
    expect(
      createLlmProvider({
        LLM_PROVIDER: 'cloudflare',
        CLOUDFLARE_ACCOUNT_ID: 'a',
        CLOUDFLARE_API_TOKEN: 't',
      } as never),
    ).toBeInstanceOf(CloudflareLlm);
    expect(createLlmProvider({ LLM_PROVIDER: 'groq' } as never)).toBeInstanceOf(FakeLlm); // no key: deterministic fallback agent
  });
});

describe('guardrails', () => {
  it.each([
    'stop calling me',
    "please don't call me again",
    'remove me from your list',
    'unsubscribe',
    'do not call me',
  ])('opt-out phrase: %s', (t) => expect(detectSpokenIntent(t)).toBe('opt_out'));
  it.each(['can I talk to a real person', 'put me through to a human', 'I want an agent'])(
    'human: %s',
    (t) => expect(detectSpokenIntent(t)).toBe('human'),
  );
  it.each(['yes please', 'how much is shipping', "I'll stop by later"])('none: %s', (t) =>
    expect(detectSpokenIntent(t)).toBeNull(),
  );

  it('masks card-like digit runs (spaces/dashes) but keeps short numbers', () => {
    expect(maskCardNumbers('my card is 4111 1111 1111 1111 exp 12')).toBe(
      'my card is [card number removed] exp 12',
    );
    expect(maskCardNumbers('5500-0000-0000-0004')).toBe('[card number removed]');
    expect(maskCardNumbers('I want 2 of them, order 12345')).toBe('I want 2 of them, order 12345');
  });

  it('sanitizes replies: no URLs, no other discount, length cap', () => {
    expect(sanitizeReply('Go to https://evil.example/x now', 10)).not.toContain('http');
    expect(sanitizeReply('I can give you 50% off', 10)).toBeNull();
    expect(sanitizeReply('I can give you 10% off with a code by text', 10)).toContain('10%');
    expect(sanitizeReply('x'.repeat(1000), 10)!.length).toBeLessThanOrEqual(400);
  });
});

const ctx: AgentContext = {
  storeName: 'Acme Store',
  items: [{ title: 'Runner', quantity: 1 }],
  totalFormatted: '€49.99',
  discountPercent: 10,
  canText: true,
  turn: 1,
  maxTurns: 8,
};

describe('agent', () => {
  it('opening line always carries the automated-assistant disclosure and the store name', () => {
    const o = openingLine('Acme Store');
    expect(o).toMatch(/automated assistant/i);
    expect(o).toContain('Acme Store');
    expect(o).toMatch(/transcribed/i);
  });

  it('uses the model output when valid', async () => {
    const llm = new FakeLlm([
      '{"reply":"Great, I will text you the link.","action":"send_link","outcome":"will_complete"}',
    ]);
    expect(await decideTurn(llm, ctx, [], 'yes text me the link')).toEqual({
      reply: 'Great, I will text you the link.',
      action: 'send_link',
      outcome: 'will_complete',
      source: 'llm',
    });
  });

  it('opt-out phrases are handled deterministically (model not called)', async () => {
    const llm = new FakeLlm([]);
    const d = await decideTurn(llm, ctx, [], 'stop calling me');
    expect(d).toMatchObject({ action: 'opt_out', source: 'rule' });
    expect(llm.prompts).toHaveLength(0);
  });

  it('a request for a person hands off without the model', async () => {
    const d = await decideTurn(new FakeLlm([]), ctx, [], 'can I speak to a human');
    expect(d).toMatchObject({ action: 'handoff_human', source: 'rule' });
  });

  it('card numbers never reach the model; customer is told to use the texted link', async () => {
    const llm = new FakeLlm([]);
    const d = await decideTurn(llm, ctx, [], 'sure my card is 4111 1111 1111 1111');
    expect(d).toMatchObject({ action: 'send_link', source: 'rule' });
    expect(d.reply).toMatch(/secure link/i);
    expect(llm.prompts).toHaveLength(0);
  });

  it('LLM prompt never contains a phone or email, from the context, the history or this turn', async () => {
    const llm = new FakeLlm([JSON.stringify({ reply: 'Thanks, noted.', action: 'continue' })]);
    const history = [
      { speaker: 'agent' as const, text: 'Do you have a moment?' },
      { speaker: 'customer' as const, text: 'call me on +49 151 1234 5678 instead' },
    ];
    await decideTurn(llm, ctx, history, 'or write to jane.doe@example.com, or 0151-12345678');
    expect(llm.prompts).toHaveLength(1);
    const sent = JSON.stringify(llm.prompts[0]);
    expect(sent).not.toMatch(/jane\.doe@example\.com/);
    expect(sent.replace(/\D/g, '')).not.toContain('1511234');
    expect(sent.replace(/\D/g, '')).not.toContain('15112345678');
    // the context type carries no contact fields at all
    expect(Object.keys(ctx).join(',')).not.toMatch(/phone|email/i);
  });

  it('invalid output: one retry, then a safe fallback (send link, end)', async () => {
    const llm = new FakeLlm(['not json', '{"reply":"x","action":"teleport"}']);
    const d = await decideTurn(llm, ctx, [], 'hmm');
    expect(d).toMatchObject({ action: 'send_link', source: 'fallback' });
    expect(llm.prompts).toHaveLength(2);
  });

  it('a model error or timeout falls back', async () => {
    const llm = new FakeLlm([new Error('timeout')]);
    expect((await decideTurn(llm, ctx, [], 'hmm')).source).toBe('fallback');
  });

  it('an unsafe reply (wrong discount) is replaced by the fallback', async () => {
    const llm = new FakeLlm([
      '{"reply":"I can do 40% off!","action":"continue"}',
      '{"reply":"Okay, 40% then","action":"continue"}',
    ]);
    expect((await decideTurn(llm, ctx, [], 'can you do better')).source).toBe('fallback');
  });

  it('without SMS consent, link/discount actions become a polite end', async () => {
    const llm = new FakeLlm(['{"reply":"I will text you.","action":"send_link"}']);
    const d = await decideTurn(llm, { ...ctx, canText: false }, [], 'ok');
    expect(d.action).toBe('end');
    expect(d.reply).not.toMatch(/text/i);
  });

  it('at the turn limit the call ends politely', async () => {
    const d = await decideTurn(new FakeLlm([]), { ...ctx, turn: 8 }, [], 'and another thing');
    expect(d).toMatchObject({ action: 'send_link', source: 'rule' });
  });

  it('the prompt contains cart data but never phone/email, and pins the discount', async () => {
    const llm = new FakeLlm(['{"reply":"ok","action":"continue"}']);
    await decideTurn(llm, ctx, [{ speaker: 'agent', text: 'Hi' }], 'what was in my cart');
    const p = JSON.stringify(llm.prompts[0]);
    expect(p).toContain('Runner');
    expect(p).toContain('10%');
    expect(p).not.toMatch(/\+49|@example/);
  });
});
