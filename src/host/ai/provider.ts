import type { AiSettings } from '../../shared/ipc.ts';
import { AppError } from '../../shared/rpc.ts';

/** One question, one answer. Nothing else in the app talks to a language model. */
export interface AiProvider {
  /** With `schema`, the answer is JSON text that should follow it. */
  ask(system: string, prompt: string, schema: Record<string, unknown> | null, signal: AbortSignal): Promise<string>;
  models(signal: AbortSignal): Promise<string[]>;
}

const TIMEOUT = 180_000;
const MAX_ANSWER = 2_000_000;
const LOOPBACK = /^(localhost|127(\.\d+){3}|\[::1\])$/;

export function createProvider(ai: AiSettings, key: string): AiProvider {
  if (!ai.enabled) throw new AppError('aiOff', 'The AI assistant is turned off');
  if (ai.provider === 'anthropic' && !key) throw new AppError('aiKey', 'An API key is needed');
  const base = ai.baseUrl || (ai.provider === 'anthropic' ? 'https://api.anthropic.com' : '');
  const url = URL.canParse(base) ? new URL(base) : null;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password)
    throw new AppError('aiAddress', 'The AI service address is not valid');
  // A key sent over plain HTTP could be read by anyone on the way.
  if (key && url.protocol === 'http:' && !LOOPBACK.test(url.hostname))
    throw new AppError('aiInsecure', 'An API key is only sent over HTTPS or to this PC');
  const address = base.replace(/\/+$/, '');
  return ai.provider === 'anthropic' ? anthropic(ai, key, address) : compatible(ai, key, address);
}

const needModel = (ai: AiSettings) => {
  if (!ai.model) throw new AppError('aiModel', 'Choose a model in the settings');
  return ai.model;
};

function anthropic(ai: AiSettings, apiKey: string, baseURL: string): AiProvider {
  // Loaded only when it is used, so an offline PC never runs this code.
  const load = async () => {
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    // Everything is given here, so nothing is picked up from the PC's environment.
    const client = new Anthropic({
      apiKey,
      authToken: null,
      baseURL,
      timeout: TIMEOUT,
      maxRetries: 1,
      logLevel: 'off',
    });
    const guard = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (e) {
        if (e instanceof AppError) throw e;
        if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError)
          throw new AppError('aiKey', 'The AI service refused the API key');
        if (e instanceof Anthropic.NotFoundError)
          throw new AppError('aiModel', `The AI service does not know this model: ${ai.model}`);
        if (e instanceof Anthropic.RateLimitError)
          throw new AppError('aiBusy', 'The AI service is busy. Try again later');
        if (e instanceof Anthropic.APIConnectionError)
          throw new AppError('aiUnreachable', 'The AI service cannot be reached');
        throw new AppError('aiFailed', e instanceof Error ? e.message : String(e));
      }
    };
    return { client, guard };
  };
  return {
    async ask(system, prompt, schema, signal) {
      const model = needModel(ai);
      const { client, guard } = await load();
      const message = await guard(() =>
        client.messages
          .stream(
            {
              model,
              max_tokens: 32_000,
              system,
              messages: [{ role: 'user', content: prompt }],
              ...(schema ? { output_config: { format: { type: 'json_schema' as const, schema } } } : {}),
            },
            { signal },
          )
          .finalMessage(),
      );
      if (message.stop_reason !== 'end_turn')
        throw new AppError('aiFailed', `The AI service stopped early: ${message.stop_reason}`);
      return message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
    },
    async models(signal) {
      const { client, guard } = await load();
      return guard(async () => (await client.models.list({ limit: 100 }, { signal })).data.map((m) => m.id));
    },
  };
}

/** Reads an answer without letting an endless one fill the memory. */
async function limited(response: Response): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of response.body ?? []) {
    text += decoder.decode(chunk as Uint8Array, { stream: true });
    if (text.length > MAX_ANSWER) throw new AppError('aiFailed', 'The answer of the AI service is too long');
  }
  return text + decoder.decode();
}

/** The chat API that most local and company-run model servers offer. */
function compatible(ai: AiSettings, key: string, base: string): AiProvider {
  const request = async (path: string, body: unknown, signal: AbortSignal): Promise<unknown> => {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${base}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        // A redirect could carry the message somewhere the user did not choose.
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT)]),
      });
      text = await limited(response);
    } catch (e) {
      if (e instanceof AppError) throw e;
      signal.throwIfAborted();
      throw new AppError('aiUnreachable', 'The AI service cannot be reached');
    }
    if (response.status === 401 || response.status === 403)
      throw new AppError('aiKey', 'The AI service refused the API key');
    if (response.status === 404) throw new AppError('aiModel', 'The AI service does not know this address or model');
    if (response.status === 429) throw new AppError('aiBusy', 'The AI service is busy. Try again later');
    if (!response.ok)
      throw new AppError('aiFailed', `The AI service answered ${response.status}: ${text.slice(0, 300)}`);
    try {
      return JSON.parse(text);
    } catch {
      throw new AppError('aiFailed', 'The answer of the AI service is not JSON');
    }
  };
  return {
    async ask(system, prompt, schema, signal) {
      const answer = (await request(
        '/chat/completions',
        {
          model: needModel(ai),
          stream: false,
          messages: [
            // Not every server can enforce a schema, so it is also part of the instructions.
            {
              role: 'system',
              content: schema
                ? `${system}\n\nAnswer with one JSON object that follows this JSON Schema:\n${JSON.stringify(schema)}`
                : system,
            },
            { role: 'user', content: prompt },
          ],
          ...(schema ? { response_format: { type: 'json_object' } } : {}),
        },
        signal,
      )) as { choices?: { message?: { content?: unknown } }[] };
      const content = answer.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim() === '')
        throw new AppError('aiFailed', 'The AI service gave no answer');
      return content;
    },
    async models(signal) {
      const answer = (await request('/models', null, signal)) as { data?: { id?: unknown }[] };
      return (answer.data ?? []).flatMap((m) => (typeof m.id === 'string' ? [m.id] : [])).slice(0, 200);
    },
  };
}
