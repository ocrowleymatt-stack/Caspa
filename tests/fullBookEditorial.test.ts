import assert from 'node:assert/strict';
import test from 'node:test';
import type { Chapter } from '../src/types';
import { editFullBook, EditorialHold } from '../src/services/fullBookEditorial';

function section(order: number, content: string): Chapter {
  return { id: String(order), order, title: `Watch ${order + 1}`, summary: 'A keeper orders the boats by their lamps.', content, plotNodeIds: [], tags: [], updatedAt: 0 };
}

const problem = 'For what felt like an eternity, the keeper waited.';
const repair = 'The keeper counted six knocks against the shutter.';
const finding = { quote: problem, problem: 'The stock phrase flattens the passage.', direction: 'Measure the wait in physical action.' };
const untouched = 'A green lamp blinked beneath the jetty, once, and went black.';

test('whole-book findings lead to a bounded repair and a separate reread', async () => {
  const checkpoints: Chapter[][] = [];
  const prompts: string[] = [];
  const original = [section(0, untouched), section(1, `${untouched}\n\n${problem}\n\nThe wind dropped.`)];
  const result = await editFullBook(original, 'An approaching boat goes missing.', 'novel', async (prompt) => {
    prompts.push(prompt);
    if (prompt.startsWith('CASPA SECTION EDITOR')) return JSON.stringify({ summary: 'The keeper is waiting for a signal.', findings: [] });
    if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) {
      assert.match(prompt, /Watch 1/);
      assert.match(prompt, /Watch 2/);
      return JSON.stringify({ findings: prompt.includes(problem) ? [{ section: 2, ...finding }] : [] });
    }
    return JSON.stringify({ patches: [{ before: problem, after: repair }] });
  }, () => {}, (chapters) => checkpoints.push(chapters));

  assert.deepEqual(result.report, { status: 'passed', sectionsReviewed: 2, passagesRevised: 1 });
  assert.equal(result.chapters[0].content, untouched);
  assert.equal(result.chapters[1].content, original[1].content.replace(problem, repair));
  assert.equal(checkpoints.length, 1);
  assert.equal(prompts.filter((prompt) => prompt.startsWith('CASPA WHOLE-BOOK EDITOR')).length, 2);
});

test('an ambiguous edit cannot modify the draft or pass review', async () => {
  let checkpoints = 0;
  await assert.rejects(editFullBook([section(0, `${problem}\n\n${untouched}\n\n${problem}`)], 'A keeper waits.', 'novel',
    async (prompt) => {
      if (prompt.startsWith('CASPA SECTION EDITOR')) return JSON.stringify({ summary: 'The keeper waits.', findings: [finding] });
      if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) return JSON.stringify({ findings: [] });
      return JSON.stringify({ patches: [{ before: problem, after: repair }] });
    }, () => {}, () => { checkpoints++; }), /missing or ambiguous/);
  assert.equal(checkpoints, 0);
});

test('an empty verdict cannot pass a draft dominated by copied prose', async () => {
  const repeated = Array.from({ length: 20 }, (_, index) => `The keeper counted ${index + 1} bells and waited for the rocking lamp to stop.`).join(' ');
  await assert.rejects(editFullBook([section(0, repeated)], 'A keeper waits.', 'novel',
    async (prompt) => {
      if (prompt.startsWith('CASPA SECTION EDITOR')) return JSON.stringify({ summary: 'The keeper waits.', findings: [] });
      if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) return JSON.stringify({ findings: [] });
      assert.match(prompt, /substantial share of the section/);
      return JSON.stringify({ patches: [] });
    }, () => {}, () => assert.fail('Repetitive prose must not pass without a valid repair.')), EditorialHold);
});
