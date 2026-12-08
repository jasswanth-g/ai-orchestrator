import { describe, expect, test } from 'bun:test';
import { CLAUDE_ALIASES, fitSchema, ollamaJson } from '../src/ollama.ts';
import { DECISION_SCHEMA, decidePrompt, noteSearch } from '../src/teams/responder.ts';

describe('ollama', () => {
  test('fitSchema clips strings and arrays and requires fields', () => {
    const out = fitSchema({ canAnswer: true, confidence: 'high', reply: 'x'.repeat(2000), why: 'ok', sources: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, DECISION_SCHEMA) as any;
    expect(out.reply.length).toBe(1500);
    expect(out.sources).toHaveLength(6);
    expect(() => fitSchema({ canAnswer: true }, DECISION_SCHEMA)).toThrow('missing "confidence"');
  });

  test('Claude names are told apart from Ollama models', () => {
    for (const m of ['opus', 'haiku', 'claude-sonnet-5-5', 'sonnet[1m]']) expect(CLAUDE_ALIASES.test(m)).toBe(true);
    for (const m of ['qwen3:14b', 'gemma3:12b', 'gpt-oss:20b']) expect(CLAUDE_ALIASES.test(m)).toBe(false);
  });

  test('a stopped Ollama gives a clear error', async () => {
    const prev = process.env.OLLAMA_HOST;
    process.env.OLLAMA_HOST = 'http://127.0.0.1:1';
    try {
      await expect(ollamaJson(DECISION_SCHEMA)('s', 'p')).rejects.toThrow('ollama serve');
    } finally {
      if (prev === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = prev;
    }
  });
});

describe('Teams decide step', () => {
  const notes = [
    { title: 'Release 4.2 goes live on Friday', labels: ['release'] },
    { title: 'HUL distributor sync runs every 15 minutes', notes: 'dms sync job' },
    { title: 'Lunch order', notes: 'biryani' },
  ];

  test('noteSearch ranks notes by shared words', async () => {
    const found = await noteSearch(async () => notes)('when is the release going live?');
    expect(found.map((n) => n.title)).toEqual(['Release 4.2 goes live on Friday']);
    expect(await noteSearch(async () => notes)('ok')).toEqual([]);
  });

  test('decidePrompt carries the conversation and the notes', () => {
    const p = decidePrompt({ chatId: 'c', chatType: 'oneOnOne', person: 'Kranthi', recent: [{ from: 'Kranthi', text: 'status of 21524?' }] }, [{ title: 'Note A', notes: 'detail' }]);
    expect(p).toContain('Kranthi: status of 21524?');
    expect(p).toContain('- Note A — detail');
    expect(decidePrompt({ chatId: 'c', chatType: 'oneOnOne', person: 'K', recent: [] }, [])).toContain('(none found)');
  });
});
