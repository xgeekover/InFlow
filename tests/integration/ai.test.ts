import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { toFlow } from '../../src/host/ai/assistant.ts';
import { createProvider } from '../../src/host/ai/provider.ts';
import { AiSettings } from '../../src/shared/ipc.ts';
import { startControlPlane } from '../helpers/control-plane.ts';

/** Stands in for both kinds of AI service. No test here talks to a real one. */
function startFake(answer: () => string) {
  const seen: { path: string; key: string; body: string }[] = [];
  let status = 200;
  const read = async (req: IncomingMessage) => {
    let s = '';
    for await (const c of req) s += c;
    return s;
  };
  const server: Server = createServer(async (req, res) => {
    const body = await read(req);
    seen.push({ path: req.url ?? '', key: String(req.headers['x-api-key'] ?? req.headers.authorization ?? ''), body });
    if (status !== 200) {
      res
        .writeHead(status, { 'content-type': 'application/json' })
        .end(JSON.stringify({ type: 'error', error: { type: 'x', message: 'no' } }));
      return;
    }
    if (req.url?.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          data: [
            { id: 'model-a', type: 'model' },
            { id: 'model-b', type: 'model' },
          ],
          has_more: false,
        }),
      );
    } else if (req.url?.includes('/v1/messages')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = (type: string, data: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event('message_start', {
        message: {
          id: 'm',
          type: 'message',
          role: 'assistant',
          model: 'model-a',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      });
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer() } });
      event('content_block_stop', { index: 0 });
      event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
      event('message_stop', {});
      res.end();
    } else
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: answer() } }] }));
  });
  return {
    seen,
    fail: (s: number) => {
      status = s;
    },
    listen: () =>
      new Promise<string>((r) =>
        server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
      ),
    close: () => new Promise((r) => server.close(r)),
  };
}
const draft = {
  name: '초안',
  description: '',
  nodes: [
    { id: 's', kind: 'start', label: '', data: '' },
    {
      id: 'a',
      kind: 'action',
      label: '작업지시',
      data: JSON.stringify({
        channelId: 'smp-mes-api',
        operation: 'request',
        address: '/work-orders',
        params: { method: 'POST' },
        payload: '{"orderNo":"1","item":"A","qty":1}',
      }),
    },
    { id: 'e', kind: 'end', label: '', data: '{}' },
  ],
  edges: [
    { source: 's', target: 'a', handle: 'out' },
    { source: 'a', target: 'e', handle: 'out' },
  ],
};

describe('AI assistant', () => {
  let wb: Awaited<ReturnType<typeof startControlPlane>>;
  let text = '';
  const fake = startFake(() => text);
  let base = '';
  let failedRun = '';
  beforeAll(async () => {
    base = await fake.listen();
    wb = await startControlPlane();
    await wb.installSample(100);
    const env = (await wb.invoke('entity.list', { kind: 'environments' })).find((e) => e.id === 'smp-env-sim')!;
    const scenario = toFlow(
      JSON.stringify({
        ...draft,
        nodes: draft.nodes.map((n) =>
          n.id === 'a'
            ? {
                ...n,
                data: JSON.stringify({
                  ...JSON.parse(n.data),
                  assertions: [{ left: 'payload.orderNo', op: 'eq', right: 'EXPECTED-SECRET-VALUE', name: '번호' }],
                }),
              }
            : n,
        ),
      }),
    );
    await wb.save('scenarios', scenario);
    const run = await wb.execute(scenario.id, env.id);
    expect(run.status).toBe('failed');
    failedRun = run.run.id;
  });
  afterAll(async () => {
    await wb.stop();
    await fake.close();
  });
  const use = (changes: Partial<AiSettings>) => {
    wb.secrets.set('k', 'key-1234567');
    return wb.invoke('settings.set', {
      ai: AiSettings.parse({ enabled: true, baseUrl: base, model: 'model-a', secretId: 'k', ...changes }),
    });
  };

  it('is off by default and sends nothing', async () => {
    await expect(wb.invoke('ai.analyzeRun', { runId: failedRun, language: 'ko' })).rejects.toMatchObject({
      code: 'aiOff',
    });
    await expect(wb.invoke('ai.models', null)).rejects.toMatchObject({ code: 'aiOff' });
    expect(fake.seen).toHaveLength(0);
  });

  for (const provider of ['anthropic', 'openai-compatible'] as const)
    it(`${provider}: analysis, draft and model list`, async () => {
      await use({ provider });
      text = '원인: 값이 다릅니다';
      expect((await wb.invoke('ai.analyzeRun', { runId: failedRun, language: 'ko' })).text).toBe(text);
      const sent = fake.seen.at(-1)!;
      expect(sent.key).toContain('key-1234567');
      expect(sent.body).toContain('번호');
      // Compared values and bodies stay here until the user allows them to leave.
      expect(sent.body).not.toContain('"orderNo');
      expect(sent.body).not.toContain('EXPECTED-SECRET-VALUE');
      expect(JSON.parse(sent.body).messages.at(-1).content).not.toContain('payload"');
      await use({ provider, sendPayloads: true });
      await wb.invoke('ai.analyzeRun', { runId: failedRun, language: 'ko' });
      expect(fake.seen.at(-1)!.body).toContain('EXPECTED-SECRET-VALUE');

      text =
        provider === 'anthropic' ? JSON.stringify(draft) : `Here it is:\n\`\`\`json\n${JSON.stringify(draft)}\n\`\`\``;
      const made = await wb.invoke('ai.draft', { type: 'scenario', prompt: '작업지시 하나', language: 'ko' });
      expect(made.issues.filter((i) => i.severity === 'error')).toEqual([]);
      expect(made.flow.graph.nodes).toHaveLength(3);
      const prompt = fake.seen.at(-1)!.body;
      expect(prompt).toContain('smp-mes-api');
      // No connection settings and no environment values.
      for (const secret of ['127.0.0.1:', '18181', 'MES_URL', 'DB_HOST', 'realConfig'])
        expect(prompt).not.toContain(secret);
      // Nothing was saved or started on its own.
      expect((await wb.invoke('entity.list', { kind: 'scenarios' })).some((s) => s.id === made.flow.id)).toBe(false);
      expect(await wb.invoke('ai.models', null)).toEqual(['model-a', 'model-b']);
    });

  it('drafts a stream, and refuses steps that a stream does not have', async () => {
    await use({ provider: 'anthropic' });
    const stream = (kind: string) =>
      JSON.stringify({
        name: 'Orders',
        description: '',
        nodes: [
          { id: 'a', kind: 'source', label: 'in', data: '{"channelId": "smp-mes-api", "listen": true}' },
          {
            id: 'b',
            kind,
            label: 'out',
            data: '{"channelId": "smp-mes-api", "operation": "request", "address": "/x"}',
          },
        ],
        edges: [{ source: 'a', target: 'b', handle: 'out' }],
      });
    text = stream('sink');
    const made = await wb.invoke('ai.draft', { type: 'pipeline', prompt: '주문을 옮겨줘', language: 'ko' });
    expect(made.flow).toMatchObject({ name: 'Orders', workers: 1 });
    const sent = fake.seen.at(-1)!.body;
    expect(sent).toContain('event streams');
    expect(sent).not.toContain('"verify"');
    text = stream('action');
    await expect(wb.invoke('ai.draft', { type: 'pipeline', prompt: 'x', language: 'ko' })).rejects.toThrow(
      /could not be used/,
    );
  });

  it('explains what went wrong', async () => {
    for (const provider of ['anthropic', 'openai-compatible'] as const) {
      await use({ provider });
      for (const [status, code] of [
        [401, 'aiKey'],
        [404, 'aiModel'],
      ] as const) {
        fake.fail(status);
        await expect(wb.invoke('ai.analyzeRun', { runId: failedRun, language: 'ko' })).rejects.toMatchObject({ code });
      }
      fake.fail(200);
      await use({ provider, model: '' });
      await expect(wb.invoke('ai.analyzeRun', { runId: failedRun, language: 'ko' })).rejects.toMatchObject({
        code: 'aiModel',
      });
      await use({ provider, baseUrl: 'http://127.0.0.1:9' });
      await expect(wb.invoke('ai.models', null)).rejects.toMatchObject({ code: 'aiUnreachable' });
    }
  });

  it('never sends a key over plain HTTP to another PC', () => {
    const settings = (baseUrl: string) => AiSettings.parse({ enabled: true, provider: 'openai-compatible', baseUrl });
    expect(() => createProvider(settings('http://10.0.0.5:8000/v1'), 'key-1234567')).toThrow(/HTTPS/);
    expect(() => createProvider(settings('http://10.0.0.5:8000/v1'), '')).not.toThrow();
    for (const bad of ['file:///etc/passwd', 'x', '', 'http://a:b@c/'])
      expect(() => createProvider(settings(bad), '')).toThrow(/address/);
  });

  it('rejects a draft that is broken or reaches for a stored password', () => {
    expect(() => toFlow('sorry')).toThrow(/not JSON/);
    expect(() => toFlow('{"name":"x"}')).toThrow(/could not be used/);
    const steal = {
      ...draft,
      nodes: draft.nodes.map((n) =>
        n.id === 'a'
          ? { ...n, data: JSON.stringify({ channelId: 'c', operation: 'o', params: { p: { $secret: 'k' } } }) }
          : n,
      ),
    };
    expect(() => toFlow(JSON.stringify(steal))).toThrow(/stored password/);
  });
});
