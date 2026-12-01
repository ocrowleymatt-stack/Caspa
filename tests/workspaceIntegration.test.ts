import assert from 'node:assert/strict';
import test from 'node:test';
import { DESK_STAGES, findWorkspaceTool, toolsForStage } from '../src/services/workspaceCatalog';
import { applyRebuildChanges, applySingleRebuildChange, chaptersNeedManuscriptSeed, detectManuscriptProposal, pickWorkshopManuscript, seedChaptersFromManuscript, selectRebuildChapter, splitManuscript, splitManuscriptChapters, splitRebuildChapters } from '../src/services/workspaceRebuild';
import { briefFromProject, collectToolCache, hydrateToolCache, mergeWorkspaceArtefacts, scopedCacheKey } from '../src/services/workspaceProjectBridge';
import { activateUserDatabase, deactivateUserDatabase } from '../src/services/userDatabaseService';
import { bindAuthentikCacheOwner, cacheOwnerScope, isSensitiveProjectCacheKey } from '../src/services/workspaceCacheKeys';
import { assertExpectedSourceVersion, HybridConflictError, summarizeVersion } from '../src/services/hybridCoreRepository';
import { readIngestFile } from '../src/services/workspaceIngest';
import { assertJobBoundToProject, jobMatchesProject } from '../src/services/jobQueueService';
import { getProjectKey } from '../src/services/researchLibraryService';

test('desk journey includes idea and structure without dropping publish', () => {
  assert.deepEqual([...DESK_STAGES], ['Library', 'Idea', 'Structure', 'Draft', 'Workshop', 'Revise', 'Finish', 'Publish']);
  assert.ok(toolsForStage('Revise').some((tool) => tool.id === 'rebuild'));
  assert.equal(findWorkspaceTool('Rip up and rebuild')?.destructive, true);
});

test('rebuild applies only accepted bounded chapter changes', () => {
  const manuscript = '# CHAPTER 1: Arrival\n\nOld arrival.\n\n# CHAPTER 2: Turn\n\nOld turn.';
  const chapters = splitManuscriptChapters(manuscript);
  assert.equal(chapters.length, 2);
  const next = applySingleRebuildChange(manuscript, {
    id: 'c1',
    chapterTitle: 'CHAPTER 1: Arrival',
    currentExcerpt: 'Old arrival.',
    proposed: 'New arrival, same facts.',
    rationale: 'Open later.',
    status: 'accepted',
  });
  assert.match(next, /New arrival, same facts/);
  assert.match(next, /Old turn/);
  const rejected = applyRebuildChanges(manuscript, [{
    id: 'c2',
    chapterTitle: 'CHAPTER 2: Turn',
    currentExcerpt: 'Old turn.',
    proposed: 'Should not apply.',
    rationale: 'No',
    status: 'rejected',
  }]);
  assert.equal(rejected, manuscript);
});

test('bounded chapter edits preserve imported spacing and continuation separators', () => {
  const source = 'Front matter  \r\n\r\nChapter 1: Watch\r\n\r\nA bell rang.  \r\n\r\n---\n\n# Chapter 2\n\nThe clock struck.';
  const [first] = splitRebuildChapters(source);
  assert.equal(first.body, 'A bell rang.');
  const revised = applySingleRebuildChange(source, {
    id: 'gold', operation: 'gold', chapterTitle: first.title, chapterIndex: first.index,
    currentExcerpt: first.body, proposed: 'The bell rang twice.', rationale: 'Clarify the signal.', status: 'pending',
  });
  assert.equal(revised, source.replace('A bell rang.', 'The bell rang twice.'));
});

test('artefact merge never overwrites canonical manuscript fields', () => {
  const merged = mergeWorkspaceArtefacts(
    { manuscript: 'CANON', whitePage: 'CANON', manuscriptSource: 'CANON', commission: { artefact: 'CANON', chapters: [] }, brief: { idea: 'seed' } },
    { brief: { idea: 'updated' }, commission: { artefact: 'SHOULD NOT WIN', chapters: [{ title: 'X' }] }, research: [{ id: 'n1' }] },
  );
  assert.equal(merged.manuscript, 'CANON');
  assert.equal(merged.whitePage, 'CANON');
  assert.equal(merged.commission.artefact, 'CANON');
  assert.equal(merged.brief.idea, 'updated');
  assert.equal(merged.research[0].id, 'n1');
});

test('project brief is derived from the server project, not a detached browser shelf', () => {
  const brief = briefFromProject({
    id: 'p1',
    title: 'Harbour Book',
    mode: 'novel',
    revision: 3,
    updatedAt: '2026-08-22T00:00:00.000Z',
    state: { brief: { idea: 'A clerk keeps the tide tables', tone: 'cold' }, hybrid: { startingIdea: 'fallback' } },
  });
  assert.equal(brief.title, 'Harbour Book');
  assert.equal(brief.idea, 'A clerk keeps the tide tables');
  assert.equal(detectManuscriptProposal('same', 'same'), false);
  assert.equal(detectManuscriptProposal('same', 'other'), true);
});

test('numbered chapter headings stay distinct so one accept cannot replace every chapter', () => {
  const manuscript = '# Chapter 1\n\nFirst watch.\n\n# Chapter 2\n\nSecond watch.';
  const chapters = splitManuscriptChapters(manuscript);
  assert.equal(chapters.length, 2);
  assert.equal(chapters[0].title, 'Chapter 1');
  assert.equal(chapters[1].title, 'Chapter 2');
  const next = applySingleRebuildChange(manuscript, {
    id: 'c1',
    chapterTitle: 'Chapter 1',
    currentExcerpt: 'First watch.',
    proposed: 'Rebuilt first watch.',
    rationale: 'Tighten the opening.',
    status: 'accepted',
  });
  assert.match(next, /Rebuilt first watch/);
  assert.match(next, /Second watch/);
  assert.equal((next.match(/Rebuilt first watch/g) || []).length, 1);
  const byIndex = applySingleRebuildChange(manuscript, {
    id: 'c2',
    chapterTitle: 'Chapter',
    chapterIndex: 1,
    currentExcerpt: 'Second watch.',
    proposed: 'Rebuilt second watch.',
    rationale: 'Keep the turn.',
    status: 'accepted',
  });
  assert.match(byIndex, /First watch/);
  assert.match(byIndex, /Rebuilt second watch/);
});

test('rebuild keeps the title page and epigraph before the first heading', () => {
  const manuscript = 'THE TITHE\n\n> The sea keeps its own books.\n\n# Chapter 1\n\nOld arrival.';
  const { preamble, chapters } = splitManuscript(manuscript);
  assert.match(preamble, /THE TITHE/);
  assert.match(preamble, /sea keeps its own books/);
  assert.equal(chapters.length, 1);
  const next = applySingleRebuildChange(manuscript, {
    id: 'c1',
    chapterTitle: 'Chapter 1',
    chapterIndex: 0,
    currentExcerpt: 'Old arrival.',
    proposed: 'New arrival.',
    rationale: 'Open later.',
    status: 'accepted',
  });
  assert.match(next, /THE TITHE/);
  assert.match(next, /sea keeps its own books/);
  assert.match(next, /New arrival/);
  assert.doesNotMatch(next, /Old arrival/);
});

test('ambiguous duplicate titles do not overwrite every matching chapter', () => {
  const manuscript = '# Interlude\n\nFirst pause.\n\n# Interlude\n\nSecond pause.';
  const next = applySingleRebuildChange(manuscript, {
    id: 'c1',
    chapterTitle: 'Interlude',
    currentExcerpt: 'First pause.',
    proposed: 'Should not spray.',
    rationale: 'Ambiguous.',
    status: 'accepted',
  });
  assert.equal(next, manuscript);
});

test('stale source versions are refused before a new immutable version is written', () => {
  assert.doesNotThrow(() => assertExpectedSourceVersion(null, null));
  assert.doesNotThrow(() => assertExpectedSourceVersion('v1', 'v1'));
  assert.doesNotThrow(() => assertExpectedSourceVersion('v1', undefined));
  assert.throws(() => assertExpectedSourceVersion('v2', 'v1'), HybridConflictError);
  assert.throws(() => assertExpectedSourceVersion('v1', null), HybridConflictError);
});

function installMemoryStorage() {
  const store = new Map<string, string>();
  const memory = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() { return store.size; },
  };
  (globalThis as any).localStorage = memory;
  return store;
}

test('browser cache keys are scoped so two projects cannot contaminate each other', () => {
  installMemoryStorage();
  const projectA = {
    id: 'proj-a',
    title: 'Harbour Book',
    mode: 'novel',
    revision: 1,
    updatedAt: '2026-08-22T00:00:00.000Z',
    state: { brief: { idea: 'tide' } },
  };
  const projectB = {
    id: 'proj-b',
    title: 'Other Book',
    mode: 'novel',
    revision: 1,
    updatedAt: '2026-08-22T00:00:00.000Z',
    state: { brief: { idea: 'ash' } },
  };
  hydrateToolCache(projectA, '# Ch\n\nALPHA');
  hydrateToolCache(projectB, '# Ch\n\nBETA');
  assert.equal(localStorage.getItem(scopedCacheKey('caspa.whitePage', 'proj-a')), '# Ch\n\nALPHA');
  assert.equal(localStorage.getItem(scopedCacheKey('caspa.whitePage', 'proj-b')), '# Ch\n\nBETA');
  assert.equal(localStorage.getItem('caspa.whitePage'), null);
  assert.equal(localStorage.getItem('caspa.whitePage.proj-a'), null);
  const fromA = collectToolCache(projectA, '# Ch\n\nOTHER');
  assert.match(String(fromA.manuscriptProposal || ''), /ALPHA/);
  assert.doesNotMatch(String(fromA.manuscriptProposal || ''), /BETA/);
  assert.equal(collectToolCache(projectA, '# Ch\n\nALPHA').manuscriptProposal, null);
});

test('identically named projects keep separate canon, research and psychology caches', () => {
  installMemoryStorage();
  const projectA = {
    id: 'proj-a',
    title: 'Harbour Book',
    mode: 'novel',
    revision: 1,
    updatedAt: '2026-08-22T00:00:00.000Z',
    state: { brief: { idea: 'tide' }, canon: { characters: [{ id: 'clerk' }], plotNodes: [], sourceMaterials: [], critiques: {} }, research: [{ id: 'note-a' }], psychology: { id: 'psy-a' } },
  };
  const projectB = {
    id: 'proj-b',
    title: 'Harbour Book',
    mode: 'novel',
    revision: 1,
    updatedAt: '2026-08-22T00:00:00.000Z',
    state: { brief: { idea: 'ash' }, canon: { characters: [{ id: 'keeper' }], plotNodes: [], sourceMaterials: [], critiques: {} }, research: [{ id: 'note-b' }], psychology: { id: 'psy-b' } },
  };
  assert.equal(getProjectKey(briefFromProject(projectA)), 'proj-a');
  assert.equal(getProjectKey(briefFromProject(projectB)), 'proj-b');
  hydrateToolCache(projectA, '# Ch\n\nALPHA');
  hydrateToolCache(projectB, '# Ch\n\nBETA');
  const fromA = collectToolCache(projectA, '# Ch\n\nALPHA');
  assert.equal((fromA.artefacts.canon?.characters as any[])[0].id, 'clerk');
  assert.equal((fromA.artefacts.research as any[])[0].id, 'note-a');
  assert.equal((fromA.artefacts.psychology as any).id, 'psy-a');
});

test('manuscript caches are user-scoped and do not survive sign-out', () => {
  installMemoryStorage();
  activateUserDatabase('author-a');
  const project = {
    id: 'proj-a',
    title: 'Harbour Book',
    mode: 'novel',
    revision: 1,
    updatedAt: '2026-08-22T00:00:00.000Z',
    state: { brief: { idea: 'tide' }, research: [{ id: 'note-a' }] },
  };
  bindAuthentikCacheOwner('author-a');
  hydrateToolCache(project, '# Ch\n\nSECRET MANUSCRIPT');
  assert.match(localStorage.getItem(scopedCacheKey('caspa.whitePage', 'proj-a')) || '', /SECRET MANUSCRIPT/);
  deactivateUserDatabase('author-a');
  assert.equal(localStorage.getItem(scopedCacheKey('caspa.whitePage', 'proj-a')), null);
  assert.equal(localStorage.getItem('caspa.activeHybridProject'), null);
  const packed = JSON.parse(localStorage.getItem('atlas.userdb.author-a') || '{}');
  assert.ok(!Object.keys(packed).some((key) => isSensitiveProjectCacheKey(key)));
  assert.doesNotMatch(JSON.stringify(packed), /SECRET MANUSCRIPT/);
});

test('manuscript caches follow Authentik uid, not the local Firebase mount', () => {
  installMemoryStorage();
  activateUserDatabase('firebase-same');
  bindAuthentikCacheOwner('ak-alice');
  const project = {
    id: 'proj-a',
    title: 'Harbour Book',
    mode: 'novel',
    revision: 1,
    updatedAt: '2026-08-22T00:00:00.000Z',
    state: { brief: { idea: 'tide' } },
  };
  hydrateToolCache(project, '# Ch\n\nSECRET-ALICE');
  const aliceKey = scopedCacheKey('caspa.whitePage', 'proj-a');
  assert.match(localStorage.getItem(aliceKey) || '', /SECRET-ALICE/);
  assert.equal(localStorage.getItem('atlas.activeUserDb'), 'firebase-same');
  assert.equal(cacheOwnerScope(), 'ak-alice');
  assert.notEqual(cacheOwnerScope(), 'firebase-same');

  bindAuthentikCacheOwner('ak-bob');
  assert.equal(localStorage.getItem(aliceKey), null);
  assert.equal(cacheOwnerScope(), 'ak-bob');
  hydrateToolCache(project, '# Ch\n\nSECRET-BOB');
  assert.match(localStorage.getItem(scopedCacheKey('caspa.whitePage', 'proj-a')) || '', /SECRET-BOB/);
  assert.notEqual(scopedCacheKey('caspa.whitePage', 'proj-a'), aliceKey);
});

test('title, contents and part headings stay as boundaries but are not rebuild targets', () => {
  const manuscript = '# Harbour Book\n\n# Contents\n\n- Chapter 1\n\n# Part One\n\n# Chapter 1\n\nThe clerk waits.\n\n# Part Two\n\nThe middle of the book.\n\n# Chapter 2\n\nThe sea arrives.';
  const { chapters } = splitManuscript(manuscript);
  assert.deepEqual(chapters.map((chapter) => chapter.title), ['Harbour Book', 'Contents', 'Part One', 'Chapter 1', 'Part Two', 'Chapter 2']);
  assert.deepEqual(splitRebuildChapters(manuscript).map((chapter) => chapter.title), ['Chapter 1', 'Chapter 2']);
  const next = applySingleRebuildChange(manuscript, {
    id: 'c1',
    chapterTitle: 'Chapter 1',
    chapterIndex: chapters.find((chapter) => chapter.title === 'Chapter 1')?.index,
    currentExcerpt: 'The clerk waits.',
    proposed: 'The clerk checks the tide.',
    rationale: 'Tighten.',
    status: 'accepted',
  });
  assert.match(next, /Harbour Book/);
  assert.match(next, /Contents/);
  assert.match(next, /Part Two/);
  assert.match(next, /The middle of the book/);
  assert.match(next, /The clerk checks the tide/);
  assert.doesNotMatch(next, /The clerk waits/);
});

test('finish recovery refuses unbound jobs and jobs bound to another project', () => {
  assert.equal(jobMatchesProject({}, 'proj-b'), false);
  assert.equal(jobMatchesProject({ projectId: 'proj-b' }, 'proj-b'), true);
  assert.equal(jobMatchesProject({ projectId: 'proj-a' }, 'proj-b'), false);
  assert.throws(() => assertJobBoundToProject({}, 'proj-b'), /not assigned/);
  assert.throws(() => assertJobBoundToProject({ projectId: 'proj-a' }, 'proj-b'), /not assigned/);
  assert.doesNotThrow(() => assertJobBoundToProject({ projectId: 'proj-b' }, 'proj-b'));
});

test('named chapters stay rebuildable and empty book titles do not', () => {
  const named = '# Arrival\n\nThe clerk waits.\n\n# Turn\n\nThe sea arrives.';
  const namedChapters = splitManuscript(named).chapters;
  assert.deepEqual(namedChapters.map((chapter) => [chapter.title, chapter.rebuildable]), [['Arrival', true], ['Turn', true]]);
  assert.equal(selectRebuildChapter(namedChapters, {}), null);
  assert.equal(selectRebuildChapter(namedChapters, { chapterTitle: 'Arrival' }), null);
  assert.equal(selectRebuildChapter(namedChapters, { chapterIndex: 0 })?.title, 'Arrival');
  assert.equal(selectRebuildChapter(namedChapters, { chapterIndex: 0, chapterTitle: 'Turn' }), null);

  const titled = '# Harbour Book\n\n# Contents\n\n- Chapter 1\n\n# Part One\n\n# Chapter 1\n\nThe clerk waits.';
  const titledChapters = splitManuscript(titled).chapters;
  assert.equal(titledChapters.find((chapter) => chapter.title === 'Harbour Book')?.rebuildable, false);
  assert.equal(titledChapters.find((chapter) => chapter.title === 'Contents')?.rebuildable, false);
  assert.equal(titledChapters.find((chapter) => chapter.title === 'Part One')?.rebuildable, false);
  assert.equal(titledChapters.find((chapter) => chapter.title === 'Chapter 1')?.rebuildable, true);
  assert.equal(selectRebuildChapter(titledChapters, { chapterIndex: 0 }), null);
  assert.equal(selectRebuildChapter(titledChapters, { chapterIndex: titledChapters.find((chapter) => chapter.title === 'Chapter 1')?.index })?.title, 'Chapter 1');
});

test('title pages with bylines or the project title are not rebuild targets', () => {
  const byline = '# Harbour Book\n\nby A. Clerk\n\n# Chapter 1\n\nThe clerk waits.';
  assert.equal(splitManuscript(byline).chapters[0].rebuildable, false);
  assert.deepEqual(splitRebuildChapters(byline).map((chapter) => chapter.title), ['Chapter 1']);

  const matched = '# Harbour Book\n\nThe clerk keeps the tide tables.\n\n# Chapter 1\n\nThe clerk waits.';
  assert.equal(splitManuscript(matched).chapters[0].rebuildable, true);
  assert.equal(splitManuscript(matched, { projectTitle: 'Harbour Book' }).chapters[0].rebuildable, false);
  assert.equal(splitRebuildChapters(matched, { projectTitle: 'Harbour Book' })[0]?.title, 'Chapter 1');
});

test('version summaries omit manuscript bodies', () => {
  const summary = summarizeVersion({
    id: 'v1',
    projectId: 'p1',
    revision: 3,
    name: 'Author save',
    trigger: 'manual-save',
    content: 'THIS MUST NOT SHIP IN THE LIST',
    checksum: 'abc',
    wordCount: 4,
    chapterCount: 1,
    sourceVersionId: null,
    createdAt: '2026-08-22T00:00:00.000Z',
  });
  assert.equal(summary?.id, 'v1');
  assert.equal((summary as any).content, undefined);
});

test('image ingest stores extracted text and refuses a truncated data URL fallback', async () => {
  const notes = new File(['Harbour clerk, 12.40 coffee'], 'notes.txt', { type: 'text/plain' });
  const textRead = await readIngestFile(notes);
  assert.equal(textRead.kind, 'text');
  assert.match(textRead.text, /12\.40 coffee/);

  const image = new File([Uint8Array.from([137, 80, 78, 71])], 'receipt.png', { type: 'image/png' });
  await assert.rejects(() => readIngestFile(image), /truncated data URL|extraction is required/i);
  const extracted = await readIngestFile(image, {
    extractImage: async ({ filename, mimeType }) => {
      assert.equal(filename, 'receipt.png');
      assert.equal(mimeType, 'image/png');
      return 'TOTAL 12.40\nCoffee, harbour window';
    },
  });
  assert.equal(extracted.kind, 'image');
  assert.equal(extracted.extracted, true);
  assert.match(extracted.text, /TOTAL 12\.40/);
  assert.doesNotMatch(extracted.text, /data:image/);
});

test('critic swarm seeds chapters from any page text, including empty stored stubs', () => {
  assert.equal(chaptersNeedManuscriptSeed([], 'The clerk washed the glass.'), true);
  assert.equal(chaptersNeedManuscriptSeed([{ content: '' }], 'The clerk washed the glass.'), true);
  assert.equal(chaptersNeedManuscriptSeed([{ content: 'Kept' }], 'The clerk washed the glass.'), false);
  assert.equal(chaptersNeedManuscriptSeed([], ''), false);

  const untitled = seedChaptersFromManuscript('The clerk washed the same glass after the tide had already turned.');
  assert.equal(untitled.length, 1);
  assert.match(untitled[0].content, /clerk washed/);

  const split = seedChaptersFromManuscript('# Arrival\n\nThe harbour window.\n\n# Turn\n\nThe sea arrived early.');
  assert.equal(split.length, 2);
  assert.equal(split[0].title, 'Arrival');
  assert.match(split[1].content, /sea arrived/);

  installMemoryStorage();
  const project = {
    id: 'proj-swarm',
    title: 'Tide Tables',
    mode: 'novel',
    revision: 1,
    updatedAt: '2026-08-22T00:00:00.000Z',
    state: {
      brief: { idea: 'tide' },
      commission: { chapters: [{ id: 'empty', title: 'Stub', content: '', order: 1 }] },
    },
  };
  hydrateToolCache(project as any, 'The clerk washed the same glass after the tide had already turned.');
  const stored = JSON.parse(localStorage.getItem(scopedCacheKey('caspa.commission', 'proj-swarm')) || '{}');
  assert.ok(Array.isArray(stored.chapters));
  assert.match(String(stored.chapters[0]?.content || ''), /clerk washed/);
});

test('workshop desk no longer runs a browser critic swarm', async () => {
  const { readFile } = await import('node:fs/promises');
  const desk = await readFile(new URL('../src/components/HybridWorkspace.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(desk, /getSwarmCritique/);
  assert.match(desk, /notes are on the paper above the page/);
  assert.match(desk, /has-workshop-report/);
});

test('workshop diagnosis prefers the live page over a saved version', () => {
  assert.equal(
    pickWorkshopManuscript('  The clerk washed the glass.  ', 'Old saved chapter.'),
    'The clerk washed the glass.',
  );
  assert.equal(pickWorkshopManuscript('   ', 'Saved only.'), 'Saved only.');
  assert.equal(pickWorkshopManuscript(undefined, '', 'From artefact.'), 'From artefact.');
  assert.equal(pickWorkshopManuscript(''), '');
});
