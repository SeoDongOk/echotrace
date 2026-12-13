import { google } from '@ai-sdk/google';
import { type LanguageModel, wrapLanguageModel } from 'ai';
import { createMockModel } from './mock-model.js';

/**
 * Minimum gap between model calls (LLM_MIN_INTERVAL_MS). The Gemini free tier rejects bursts with
 * 429 "quota exceeded", and one evaluation fires 10+ calls in a few seconds.
 * ponytail: one global queue in this process; per-model buckets if several models run at once.
 */
function throttled(model: LanguageModel & object, gapMs: number) {
  let next = 0;
  const wait = async () => {
    const at = Math.max(Date.now(), next);
    next = at + gapMs;
    await new Promise((r) => setTimeout(r, at - Date.now()));
  };
  return wrapLanguageModel({
    model: model as Parameters<typeof wrapLanguageModel>[0]['model'],
    middleware: {
      wrapGenerate: async ({ doGenerate }) => (await wait(), doGenerate()),
      wrapStream: async ({ doStream }) => (await wait(), doStream()),
    },
  });
}

/** AGENT_MODEL=mock (default, free) or a Gemini model id such as gemini-3.5-flash-lite. */
export function createModel(id = process.env.AGENT_MODEL ?? 'mock'): LanguageModel {
  if (id === 'mock') return createMockModel();
  const gap = Number(process.env.LLM_MIN_INTERVAL_MS ?? 0);
  return gap > 0 ? throttled(google(id), gap) : google(id);
}
