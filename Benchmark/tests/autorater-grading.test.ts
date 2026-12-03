// The grading loop. The first three groups are ported from gdp at commit 7722d45 (committed code):
// test/autorater-onpoint.test.ts, test/autorater-retry.test.ts and test/autorater-acceptance.test.ts,
// with the judge call mocked at this platform's client instead of gdp's Gemini client.
// The last group covers what this platform changed: one statement per call, five retries, and stopping on a fatal error.
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env['BENCH_JUDGE_MOCK'] = '';
  process.env['OPENROUTER_API_KEY'] = 'test-key-not-real';
});

type Call = { parts: unknown[]; text: string; thinkingLevel?: string; maxOutputTokens?: number; seed?: number; schema: string };
const calls = vi.hoisted(() => [] as Call[]);
const behaviour = vi.hoisted(() => ({ reply: null as null | ((call: Call, index: number) => unknown), delay: 0, inflight: 0, max: 0 }));

vi.mock('@/judge/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/judge/client')>();
  return {
    ...original,
    generateJson: async (input: { parts: unknown[]; thinkingLevel?: string; maxOutputTokens?: number; seed?: number; jsonSchema: { name: string } }) => {
      const call: Call = {
        parts: input.parts,
        text: input.parts.filter((part): part is string => typeof part === 'string').join('\n'),
        thinkingLevel: input.thinkingLevel,
        maxOutputTokens: input.maxOutputTokens,
        seed: input.seed,
        schema: input.jsonSchema.name,
      };
      calls.push(call);
      behaviour.inflight += 1;
      behaviour.max = Math.max(behaviour.max, behaviour.inflight);
      if (behaviour.delay) await new Promise((resolve) => setTimeout(resolve, behaviour.delay));
      behaviour.inflight -= 1;
      const value = behaviour.reply!(call, calls.length);
      return { value, usage: { promptTokens: 10, outputTokens: 5, totalTokens: 15 }, costUsd: 0.001, model: 'm', provider: 'p', latencyMs: 0 };
    },
  };
});

import { JudgeError } from '@/judge/client';
import { ACCEPTANCE } from '@/judge/fileScope';
import { gradeStatements, type GradeStatement } from '@/judge/autorater';

const idsOf = (call: Call) => [...String(call.parts.at(-1)).matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]!);
const noWait = async () => undefined;

const zip = { id: 'out-1', name: 'index.zip', parts: ['CONSIDERED OUTPUT: index.zip'], delivery: 'archive' as const, sha256: 'x', bytes: 1 };
const html = { id: 'out-2', name: 'index.html', parts: ['CONSIDERED OUTPUT: index.html'], delivery: 'native' as const, sha256: 'y', bytes: 1 };
const deck = { id: 'out-1', name: 'deck.pdf', parts: ['CONSIDERED OUTPUT: deck.pdf'], delivery: 'native' as const, sha256: 'x', bytes: 1 };

const offline: GradeStatement = {
  id: 'a',
  seat: 1,
  tag: 'Format/File',
  statement: 'Double-clicking the main HTML page of the delivered website opens the full site with no server, setup step or internet connection.',
  scope: 'output',
  inputFileIds: [],
  outputFile: null,
};

beforeEach(() => {
  calls.length = 0;
  behaviour.delay = 0;
  behaviour.inflight = 0;
  behaviour.max = 0;
});

describe('gradeStatements on-point evidence (gdp)', () => {
  beforeEach(() => {
    behaviour.reply = (call) => {
      const ids = idsOf(call);
      const ping = calls.filter((item) => item.text.includes('Double-clicking')).length;
      return {
        verdicts:
          ping === 1
            ? ids.map((id) => ({ id, answer: 'Yes', evidence: 'The app.js RESOURCES array contains 26 objects.' }))
            : ids.map((id) => ({ id, answer: 'No', evidence: 'Relative paths link the HTML, CSS and JS with no server, setup step or CDN.' })),
      };
    };
  });

  it('repeats the statement before and after the files', async () => {
    await gradeStatements({ statements: [offline], outputs: [html], inputs: [], taskContext: 'Task: Site', defectInventory: [], wait: noWait });
    const blob = calls[0]!.text;
    const first = blob.slice(0, blob.indexOf('TASK CONTEXT'));
    expect(blob).toMatch(/STATEMENTS TO GRADE/);
    expect(first).toMatch(/STATEMENTS TO GRADE/);
    expect(blob.lastIndexOf('STATEMENTS TO GRADE')).toBeGreaterThan(blob.indexOf('STATEMENTS TO GRADE'));
  });

  it('does not keep an off-point archive first ping — the retry must grade the statement', async () => {
    const result = await gradeStatements({ statements: [offline], outputs: [zip], inputs: [], taskContext: 'Task: Site', defectInventory: [], wait: noWait });
    expect(result.errors).toEqual({});
    expect(result.answers).toEqual({ a: false });
    expect(result.evidence.a).toMatch(/relative paths|no server/i);
    expect(result.evidence.a).not.toMatch(/RESOURCES/);
    expect(calls.length).toBe(2);
    expect(result.attempts.a).toBe(2);
  });

  it('keeps a native first ping even when evidence is a recited file fact', async () => {
    const result = await gradeStatements({ statements: [offline], outputs: [html], inputs: [], taskContext: 'Task: Site', defectInventory: [], wait: noWait });
    expect(result.errors).toEqual({});
    expect(calls.length).toBe(1);
    expect(result.evidence.a).toMatch(/RESOURCES/);
  });
});

describe('gradeStatements retry ping (gdp)', () => {
  it('fits a Yes or No on the retry when the first ping is empty', async () => {
    behaviour.reply = (call, index) => (index === 1 ? { verdicts: [] } : { verdicts: idsOf(call).map((id) => ({ id, answer: 'No', evidence: 'The screenshot does not show that state.' })) });
    const result = await gradeStatements({
      statements: [{ id: 'a', seat: 5, tag: 'Visual - Layout', statement: 'Hovering the filter chip highlights it.', scope: 'output', inputFileIds: [], outputFile: null }],
      outputs: [html],
      inputs: [],
      taskContext: 'Task: Site',
      defectInventory: [],
      wait: noWait,
    });
    expect(result.errors).toEqual({});
    expect(result.answers).toEqual({ a: false });
    expect(result.evidence.a).toMatch(/screenshot/i);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.maxOutputTokens).toBeGreaterThanOrEqual(8192);
    expect(calls[0]?.thinkingLevel).toBe('LOW');
    expect(calls[1]?.thinkingLevel).toBe('LOW');
  });

  it('does not attach an unrelated defect inventory row to the grade ping', async () => {
    behaviour.reply = (call) => ({ verdicts: idsOf(call).map((id) => ({ id, answer: 'No', evidence: 'The fonts are not embedded.' })) });
    await gradeStatements({
      statements: [{ id: 'a', seat: 2, tag: 'Format/File', statement: 'Each of the Rajdhani and Poppins fonts is embedded in the delivered Complete Directory PDF.', scope: 'output', inputFileIds: [], outputFile: null }],
      outputs: [html],
      inputs: [],
      taskContext: 'Task: Site',
      defectInventory: ['Floating section bar navigation buttons overlap and collide into an unreadable tangle on mobile viewport (390px wide screenshot).'],
      wait: noWait,
    });
    expect(calls[0]?.text).not.toMatch(/Floating section bar/i);
    expect(calls[0]?.text).not.toMatch(/DEFECT_INVENTORY/i);
  });
});

describe('gradeStatements with acceptance criteria (gdp)', () => {
  it('attaches the criteria only to statements that link them', async () => {
    behaviour.reply = (call) => ({ verdicts: idsOf(call).map((id) => ({ id, answer: 'Yes', evidence: 'ok' })) });
    const criteria = 'ACCEPTANCE CRITERIA:\nEvery slide has a title.\n\nADDITIONAL ACCEPTANCE CRITERIA:\nLogo bottom right.';
    const result = await gradeStatements({
      statements: [
        { id: 'a', seat: 1, tag: 'Content - Semantics', statement: 'Every slide carries a title as required.', scope: 'inputs', inputFileIds: [ACCEPTANCE], outputFile: null },
        { id: 'b', seat: 2, tag: 'Visual - Layout', statement: 'The cover photo fills the slide.', scope: 'output', inputFileIds: [], outputFile: null },
      ],
      outputs: [deck],
      inputs: [],
      taskContext: 'Task: Deck',
      acceptanceCriteria: criteria,
      defectInventory: [],
      wait: noWait,
    });
    expect(result.errors).toEqual({});
    const linked = calls.find((call) => call.text.includes('[s001]'))!;
    const plain = calls.find((call) => call.text.includes('[s002]'))!;
    expect(linked.text).toContain('ADDITIONAL ACCEPTANCE CRITERIA:\nLogo bottom right.');
    expect(plain.text).not.toContain('ACCEPTANCE CRITERIA');
  });
});

describe('this platform: one statement per call, five retries, then a recorded error', () => {
  const two: GradeStatement[] = [
    { id: 'a', seat: 1, tag: 'Content - Semantics', statement: 'The home page lists opening hours.', scope: 'output', inputFileIds: [], outputFile: null },
    { id: 'b', seat: 2, tag: 'Content - Semantics', statement: 'The about page names the bakery.', scope: 'output', inputFileIds: [], outputFile: null },
  ];

  it('never puts two statements in one call, and sends the pass number as the seed', async () => {
    behaviour.reply = (call) => ({ verdicts: idsOf(call).map((id) => ({ id, answer: 'Yes', evidence: 'ok' })) });
    const result = await gradeStatements({ statements: two, outputs: [html], inputs: [], taskContext: 'Task: Site', defectInventory: [], seed: 2, wait: noWait });
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(idsOf(call)).toHaveLength(1);
      expect(call.text).not.toMatch(/ISOLATE EACH STATEMENT/);
      expect(call.seed).toBe(2);
    }
    expect(result.answers).toEqual({ a: true, b: true });
    expect(result.usage.calls).toBe(2);
    expect(result.costUsd).toBeCloseTo(0.002);
    expect(result.providers).toEqual({ p: 2 });
  });

  it('respects the limit on calls in flight', async () => {
    behaviour.delay = 20;
    behaviour.reply = (call) => ({ verdicts: idsOf(call).map((id) => ({ id, answer: 'Yes', evidence: 'ok' })) });
    await gradeStatements({ statements: two, outputs: [html], inputs: [], taskContext: 'Task: Site', defectInventory: [], concurrency: 1, wait: noWait });
    expect(behaviour.max).toBe(1);
  });

  it('tries a statement six times in all, then records an error and no answer', async () => {
    const waits: number[] = [];
    behaviour.reply = (call) => {
      if (call.text.includes('opening hours')) throw new JudgeError('server', 'The judge returned HTTP 503');
      return { verdicts: idsOf(call).map((id) => ({ id, answer: 'Yes', evidence: 'ok' })) };
    };
    const result = await gradeStatements({
      statements: two,
      outputs: [html],
      inputs: [],
      taskContext: 'Task: Site',
      defectInventory: [],
      concurrency: 1,
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    expect(calls.filter((call) => call.text.includes('opening hours'))).toHaveLength(6);
    expect(waits).toHaveLength(5);
    expect(result.answers).toEqual({ b: true });
    expect(result.errors.a).toMatch(/HTTP 503/);
    expect(result.errors.a).toMatch(/6 tries/);
    expect(result.attempts.a).toBe(6);
    expect(result.fatal).toBeNull();
  });

  it('waits as long as the provider asks after a rate limit', async () => {
    const waits: number[] = [];
    behaviour.reply = (call, index) => {
      if (index === 1) throw new JudgeError('rate_limit', 'The judge returned HTTP 429', 429, 7_000);
      return { verdicts: idsOf(call).map((id) => ({ id, answer: 'No', evidence: 'The page does not list hours.' })) };
    };
    const result = await gradeStatements({
      statements: [two[0]!],
      outputs: [html],
      inputs: [],
      taskContext: 'Task: Site',
      defectInventory: [],
      wait: async (ms) => {
        waits.push(ms);
      },
    });
    expect(waits).toEqual([7_000]);
    expect(result.answers).toEqual({ a: false });
    expect(result.errors).toEqual({});
  });

  it('stops the pass at once on an error another try cannot fix', async () => {
    behaviour.reply = () => {
      throw new JudgeError('payment', 'The judge returned HTTP 402: no credit');
    };
    const result = await gradeStatements({ statements: two, outputs: [html], inputs: [], taskContext: 'Task: Site', defectInventory: [], concurrency: 1, wait: noWait });
    expect(calls).toHaveLength(1);
    expect(result.fatal).toMatch(/402/);
    expect(result.answers).toEqual({});
    expect(Object.keys(result.errors).sort()).toEqual(['a', 'b']);
  });

  it('makes the defect inventory once and shares it between statements', async () => {
    behaviour.reply = (call) => (call.schema === 'defect_inventory' ? { defects: ['The heading names the wrong bakery.'] } : { verdicts: idsOf(call).map((id) => ({ id, answer: 'No', evidence: 'The about page misspells the bakery.' })) });
    const result = await gradeStatements({ statements: two, outputs: [html], inputs: [], taskContext: 'Task: Site', wait: noWait });
    expect(calls.filter((call) => call.schema === 'defect_inventory')).toHaveLength(1);
    expect(result.defectInventory).toEqual(['The heading names the wrong bakery.']);
    const about = calls.find((call) => call.schema === 'verdicts' && call.text.includes('about page names'))!;
    const hours = calls.find((call) => call.schema === 'verdicts' && call.text.includes('opening hours'))!;
    expect(about.text).toMatch(/DEFECT_INVENTORY/);
    expect(hours.text).not.toMatch(/DEFECT_INVENTORY/);
  });
});
