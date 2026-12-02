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

test('whole-book excerpt references use exact manuscript text even when the quote is paraphrased', async () => {
  const source = `${untouched}\n\n${problem}`;
  const revised = source.replace(problem, repair);
  const result = await editFullBook([section(0, source)], 'A keeper waits.', 'novel', async (prompt) => {
    if (prompt.startsWith('CASPA SECTION EDITOR')) return JSON.stringify({ summary: 'The keeper waits.', findings: [] });
    if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) {
      assert.match(prompt, /"excerpt":1,"text":/);
      return JSON.stringify({ findings: prompt.includes(problem) ? [
        { ...finding, section: 1, excerpt: 1, quote: 'The keeper waited forever.' },
      ] : [] });
    }
    if (prompt.startsWith('CASPA EDIT PRESERVATION REVIEW')) return JSON.stringify({ accepted: true, losses: [] });
    assert.ok(prompt.includes(JSON.stringify(source)));
    return JSON.stringify({ patches: [{ before: source, after: revised }] });
  }, () => {}, () => {});
  assert.equal(result.chapters[0].content, revised);
  assert.equal(result.report.passagesRevised, 1);
});

test('a section finding gets one chance to replace a paraphrase with a source quote', async () => {
  for (const corrected of [true, false]) {
    let correctionCalls = 0;
    const original = section(0, `${untouched}\n\n${problem}`);
    const saved: string[] = [];
    const review = editFullBook([original], 'A lighthouse keeper waits.', 'novel', async (prompt) => {
      if (prompt.startsWith('CASPA SECTION EDITOR')) {
        const retry = prompt.includes('FINDING CORRECTION');
        if (retry) correctionCalls++;
        return JSON.stringify({ summary: 'The keeper waits.', findings: prompt.includes(problem)
          ? [{ ...finding, quote: retry && corrected ? problem : 'The keeper waited a very long time.' }]
          : [] });
      }
      if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) return JSON.stringify({ findings: [] });
      if (prompt.startsWith('CASPA EDIT PRESERVATION REVIEW')) return JSON.stringify({ accepted: true, losses: [] });
      return JSON.stringify({ patches: [{ before: problem, after: repair }] });
    }, () => {}, (chapters) => saved.push(chapters[0].content!));
    if (corrected) {
      const result = await review;
      assert.deepEqual(saved, [`${untouched}\n\n${repair}`]);
      assert.equal(result.report.passagesRevised, 1);
    } else {
      await assert.rejects(review, /without a verifiable passage/);
      assert.deepEqual(saved, []);
    }
    assert.equal(correctionCalls, 1);
  }
});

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
    if (prompt.startsWith('CASPA EDIT PRESERVATION REVIEW')) return JSON.stringify({ accepted: true, losses: [] });
    return JSON.stringify({ patches: [{ before: problem, after: repair }] });
  }, () => {}, (chapters) => checkpoints.push(chapters));

  assert.deepEqual(result.report, { status: 'passed', sectionsReviewed: 2, passagesRevised: 1 });
  assert.equal(result.chapters[0].content, untouched);
  assert.equal(result.chapters[1].content, original[1].content.replace(problem, repair));
  assert.equal(checkpoints.length, 1);
  assert.equal(prompts.filter((prompt) => prompt.startsWith('CASPA WHOLE-BOOK EDITOR')).length, 2);
});

test('an ambiguous edit is kept out of the manuscript and referred to whole-book review', async () => {
  let checkpoints = 0;
  const source = `${problem}\n\n${untouched}\n\n${problem}`;
  const result = await editFullBook([section(0, source)], 'A keeper waits.', 'novel',
    async (prompt) => {
      if (prompt.startsWith('CASPA SECTION EDITOR')) return JSON.stringify({ summary: 'The keeper waits.', findings: [finding] });
      if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) return JSON.stringify({ findings: [] });
      return JSON.stringify({ patches: [{ before: problem, after: repair }] });
    }, () => {}, () => { checkpoints++; });
  assert.equal(result.chapters[0].content, source);
  assert.deepEqual(result.report.sectionsRetained, [1]);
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

test('a rejected rewrite keeps the original while the next section is repaired and the book reread', async () => {
  const source = [section(0, `${untouched}\n\n${problem}`), section(1, `The wind dropped. ${problem}`)];
  const reads: number[] = [];
  let wholeReads = 0;
  const checkpoints: Chapter[][] = [];
  const result = await editFullBook(source, 'A keeper waits.', 'novel', async (prompt) => {
    if (prompt.startsWith('CASPA SECTION EDITOR')) {
      reads.push(prompt.includes('SECTION 1:') ? 1 : 2);
      return JSON.stringify({ summary: 'The keeper waits.', findings: prompt.includes(problem) ? [finding] : [] });
    }
    if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) {
      if (++wholeReads > 1) {
        assert.match(prompt, /SECTIONS KEPT IN THEIR ORIGINAL WORDING/);
        assert.match(prompt, /loses essential meaning in section 1/);
        assert.match(prompt, /counted six knocks/);
      }
      return JSON.stringify({ findings: [] });
    }
    if (prompt.startsWith('CASPA EDIT PRESERVATION REVIEW')) {
      return JSON.stringify(prompt.includes('SECTION: Watch 1') ? { accepted: false, losses: [
        { edit: 1, quote: problem, reason: 'Retain the narrator’s subjective sense of time.' },
      ] } : { accepted: true, losses: [] });
    }
    if (prompt.includes('SECTION 1:')) assert.match(prompt, /ADJACENT SCENE TEXT: .*The wind dropped/);
    const after = prompt.includes('PRESERVATION FEEDBACK') ? 'The keeper counted seven knocks against the shutter.' : repair;
    return JSON.stringify({ patches: [{ before: problem, after }] });
  }, () => {}, (chapters) => checkpoints.push(chapters));

  assert.deepEqual(reads, [1, 2, 2]);
  assert.equal(wholeReads, 2);
  assert.equal(result.chapters[0].content, source[0].content);
  assert.equal(result.chapters[1].content, `The wind dropped. ${repair}`);
  assert.deepEqual(result.report, { status: 'passed', sectionsReviewed: 2, passagesRevised: 1, sectionsRetained: [1] });
  assert.equal(checkpoints.length, 1);
});

test('the ferry-office rewrite retries from the original when the stakes disappear', async () => {
  const original = 'Mara was very nervous when she came into the old ferry office. The brass key would let her brother leave on the last ferry. He always left her to deal with the difficult things. She pushed the key towards him, then saw the return ticket under his thumb. She drew the key back. “What time will we get home?”';
  const smooth = 'Mara came into the ferry office with the brass key. Rain dripped from her coat onto the floor. Her brother stood at the counter and held out his hand. She set the key down and gave it a push. The return ticket lay beneath his thumb. She drew the key back. “What time will we get home?”';
  const repaired = 'Rain ran off Mara’s coat as she put the brass key on the ferry-office counter. “Last boat,” her brother said, holding out his hand. “And who locks up after you this time?” She pushed the key towards him, then saw the return ticket under his thumb. She drew the key back. “What time will we get home?”';
  const sources = [section(0, original)];
  const checkpoints: string[] = [];
  let reviews = 0;
  let retries = 0;
  const result = await editFullBook(sources, 'Mara misreads her brother’s intention.', 'novel', async (prompt) => {
    if (prompt.startsWith('CASPA SECTION EDITOR')) return JSON.stringify({
      summary: 'Mara sees the ticket and realises her brother intends to return.',
      findings: prompt.includes(original) ? [{ quote: original, problem: 'The scene names emotions it could imply.', direction: 'Dramatise the pressure.' }] : [],
    });
    if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) return JSON.stringify({ findings: [] });
    if (prompt.startsWith('CASPA EDIT PRESERVATION REVIEW')) {
      reviews++;
      return JSON.stringify(prompt.includes(smooth) ? { accepted: false, losses: [
        { edit: 1, quote: 'The brass key would let her brother leave on the last ferry.', reason: 'Restore why he needs the key now.' },
        { edit: 1, quote: 'He always left her to deal with the difficult things.', reason: 'Restore the burden he leaves Mara.' },
      ] } : { accepted: true, losses: [] });
    }
    if (prompt.includes('PRESERVATION FEEDBACK')) {
      assert.match(prompt, /Restore the burden he leaves Mara/);
      assert.ok(prompt.includes(JSON.stringify(smooth)));
      retries++;
      if (retries === 1) return JSON.stringify({ patches: [{ before: original, after: smooth }] });
      assert.match(prompt, /last batch repeated a replacement/);
      return JSON.stringify({ patches: [
        { before: original, after: repaired },
        { before: 'She drew the key back.', after: 'She drew the key back.' },
      ] });
    }
    return JSON.stringify({ patches: [{ before: original, after: smooth }] });
  }, () => {}, (chapters) => checkpoints.push(chapters[0].content));

  assert.equal(reviews, 2);
  assert.equal(retries, 2);
  assert.equal(result.report.passagesRevised, 1);
  assert.equal(result.chapters[0].content, repaired);
  assert.deepEqual(checkpoints, [repaired]);
  assert.equal(sources[0].content, original);
});

test('unchanged patches alone cannot resolve a finding', async () => {
  await assert.rejects(editFullBook([section(0, problem)], 'A keeper waits.', 'novel', async (prompt) => {
    if (prompt.startsWith('CASPA SECTION EDITOR')) return JSON.stringify({ summary: 'The keeper waits.', findings: [finding] });
    if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) return JSON.stringify({ findings: [{ ...finding, section: 1 }] });
    assert.match(prompt, /^CASPA PASSAGE EDITOR/);
    return JSON.stringify({ patches: [{ before: problem, after: problem }] });
  }, () => {}, () => assert.fail('An unchanged patch must not create a checkpoint.')), /Material editorial issues remain/);
});

test('an overlapping patch gets one correction before preservation review', async () => {
  const initial = section(0, `${untouched} ${problem}`);
  const overlapping = [
    { before: problem, after: repair },
    { before: initial.content, after: `${untouched} ${repair}` },
  ];
  for (const correctsOverlap of [true, false]) {
    const phases: string[] = [];
    const saved: string[] = [];
    const run = editFullBook([initial], 'A keeper waits.', 'novel', async (prompt) => {
      if (prompt.startsWith('CASPA SECTION EDITOR')) return JSON.stringify({
        summary: 'The keeper waits.', findings: prompt.includes(problem) ? [finding] : [],
      });
      if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) return JSON.stringify({ findings: [] });
      if (prompt.startsWith('CASPA EDIT PRESERVATION REVIEW')) {
        phases.push('preservation');
        return JSON.stringify({ accepted: true, losses: [] });
      }
      const retry = prompt.includes('OVERLAPPING SOURCE');
      phases.push(retry ? 'correction' : 'proposal');
      if (retry) assert.ok(prompt.includes(JSON.stringify(initial.content)));
      return JSON.stringify({ patches: retry && correctsOverlap ? [overlapping[0]] : overlapping });
    }, () => {}, (chapters) => { saved.push(chapters[0].content); });

    if (correctsOverlap) {
      const result = await run;
      assert.equal(result.chapters[0].content, `${untouched} ${repair}`);
      assert.deepEqual(saved, [result.chapters[0].content]);
      assert.deepEqual(phases, ['proposal', 'correction', 'preservation']);
    } else {
      const result = await run;
      assert.equal(result.chapters[0].content, initial.content);
      assert.deepEqual(result.report.sectionsRetained, [1]);
      assert.deepEqual(saved, []);
      assert.deepEqual(phases, ['proposal', 'correction']);
    }
  }
});

test('an unflagged rewrite is rejected and only the corrected edit reaches the reviewer', async () => {
  const voice = 'My father examined the font as if it might need wiring.';
  const source = section(0, `${voice} ${untouched} ${problem}`);
  let editorCalls = 0;
  let preservationCalls = 0;
  const result = await editFullBook([source], 'Keep the dry family humour.', 'novel', async (prompt) => {
    if (prompt.startsWith('CASPA SECTION EDITOR')) return JSON.stringify({
      summary: 'The keeper waits.', findings: prompt.includes(problem) ? [finding] : [],
    });
    if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) return JSON.stringify({ findings: [] });
    if (prompt.startsWith('CASPA EDIT PRESERVATION REVIEW')) {
      preservationCalls++;
      const changes = JSON.parse(prompt.split('CHANGES: ')[1]);
      assert.deepEqual(changes.map(({ before, after }) => ({ before, after })), [{ before: problem, after: repair }]);
      return JSON.stringify({ accepted: true, losses: [] });
    }
    editorCalls++;
    if (editorCalls === 1) return JSON.stringify({ patches: [
      { before: problem, after: repair },
      { before: voice, after: 'My father checked the font.' },
    ] });
    assert.match(prompt, /previous batch included an unflagged edit/);
    return JSON.stringify({ patches: [{ before: problem, after: repair }] });
  }, () => {}, () => {});
  assert.equal(editorCalls, 2);
  assert.equal(preservationCalls, 1);
  assert.equal(result.chapters[0].content, `${voice} ${untouched} ${repair}`);
});
