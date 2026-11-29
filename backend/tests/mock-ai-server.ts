/**
 * MOCK AI provider for tests: a local HTTP server that speaks the Claude Messages API
 * (POST …/v1/messages) and the OpenAI-style Chat Completions API (POST …/chat/completions).
 * It is NOT a real AI: every answer is scripted by the test. It lets the real provider adapters,
 * retries, timeouts and error handling run over real HTTP without a key or the internet.
 */
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockStep {
  readonly status?: number;
  /** Object → JSON; string → sent as is (for malformed JSON). Default: a successful answer with `text`. */
  readonly body?: unknown;
  readonly text?: string;
  readonly stopReason?: string;
  readonly headers?: Record<string, string>;
  readonly delayMs?: number;
  readonly waitFor?: Promise<void>;
}

export interface RecordedRequest {
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: any;
}

export class MockAiServer {
  readonly requests: RecordedRequest[] = [];
  private readonly steps: MockStep[] = [];
  private server: Server | null = null;
  /** Answer used when no step is queued. */
  defaultText = 'Ответ тестового сервера.';

  /** Queues answers for the next requests, in order. */
  queue(...steps: MockStep[]): void {
    this.steps.push(...steps);
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        let body: unknown;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          body = null;
        }
        const path = req.url ?? '/';
        this.requests.push({ path, headers: req.headers, body });
        const step = this.steps.shift() ?? {};
        const openAi = path.endsWith('/chat/completions');
        const status = step.status ?? 200;
        const payload =
          step.body !== undefined
            ? step.body
            : status === 200
              ? openAi
                ? { id: 'chatcmpl-mock', choices: [{ index: 0, message: { role: 'assistant', content: step.text ?? this.defaultText }, finish_reason: step.stopReason ?? 'stop' }], usage: { prompt_tokens: 210, completion_tokens: 40 } }
                : { id: 'msg_mock', type: 'message', role: 'assistant', content: [{ type: 'text', text: step.text ?? this.defaultText }], stop_reason: step.stopReason ?? 'end_turn', usage: { input_tokens: 210, output_tokens: 40 } }
              : { type: 'error', error: { type: 'api_error', message: 'mock error' } };
        const send = () => {
          if (res.destroyed) return;
          const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
          res.writeHead(status, { 'content-type': 'application/json', 'request-id': `req_mock_${this.requests.length}`, 'x-request-id': `req_mock_${this.requests.length}`, ...step.headers });
          res.end(text);
        };
        if (step.waitFor !== undefined) void step.waitFor.then(send);
        else if (step.delayMs !== undefined) setTimeout(send, step.delayMs);
        else send();
      });
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    this.server = null;
  }
}
