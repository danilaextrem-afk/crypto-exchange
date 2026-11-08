import { AiProviderError } from '../ai/provider.ts';
import type { AiProvider, AiRequest, AiResponse } from '../ai/provider.ts';

/**
 * LOCAL IMITATION of an AI provider, for development and the end-to-end check of the chat screens
 * only (`FAKE_AI=1 npm run dev:fake`; `FAKE_AI=down` imitates a provider that does not answer). It does not think: it answers with a fixed text that says it
 * is an imitation, repeats the question and, for the assistant, the numbers it was given. It is not
 * reachable from src/main.ts and never runs in production. The real provider is connected by the AI
 * team through the same AiProvider interface (docs/integration/AI-CONTRACT.md).
 */
export class FakeAiProvider implements AiProvider {
  readonly name = 'local-imitation';
  readonly model = 'none';
  private readonly down: boolean;
  private readonly delayMs: number;

  /** `down`: imitate a provider that does not answer (FAKE_AI=down). `delayMs`: answer this much later (FAKE_AI_DELAY_MS). */
  constructor(options: { down?: boolean; delayMs?: number } = {}) {
    this.down = options.down === true;
    this.delayMs = Math.max(0, Math.min(options.delayMs ?? 0, 60_000));
  }

  async complete(request: AiRequest): Promise<AiResponse> {
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.down) throw new AiProviderError('unavailable', 'local imitation: provider is down');
    const question = request.messages[request.messages.length - 1]?.content ?? '';
    // The data block is appended after the instructions (the instructions also mention the tag).
    const start = request.system.lastIndexOf('<reference_data>');
    const end = request.system.lastIndexOf('</reference_data>');
    const reference = start !== -1 && end > start ? request.system.slice(start + '<reference_data>'.length, end).trim() : '';
    const text = [
      'Это ответ локальной имитации AI-провайдера: настоящий AI на этом сервере не подключён.',
      `Ваш вопрос: «${question.slice(0, 200)}».`,
      reference !== '' ? `Справочные данные, которые сервер приложил к вопросу: ${reference.slice(0, 240)}${reference.length > 240 ? '…' : ''}` : 'Справочных данных к этому вопросу сервер не приложил.',
    ].join('\n');
    return { text, inputTokens: Math.ceil((request.system.length + question.length) / 4), outputTokens: Math.ceil(text.length / 4), finish: 'complete', stopReason: 'end_turn', requestId: null, attempts: 1 };
  }
}
