import type { Chapter } from '../types';
import { normaliseSentence, scanProse } from '../lib/caspa-editorial-quality';
import { extractJsonObject } from './workspaceCouncil';

type Completion = (prompt: string) => Promise<string>;
type Finding = { order: number; quote: string; problem: string; direction: string };
type Reading = { order: number; summary: string; findings: Finding[] };
type RetainedSection = { section: number; reason: string; findings: Finding[] };
type EditorialReport = { status: 'passed'; sectionsReviewed: number; passagesRevised: number; sectionsRetained?: number[] };
type ReadingCache = Map<string, { text: string; reading: Reading }>;

export class EditorialHold extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EditorialHold';
  }
}

const WINDOW_SIZE = 20_000;
const CONCURRENCY = 2;
const REVISION_ROUNDS = 2;

function windows(text: string): string[] {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    const limit = Math.min(start + WINDOW_SIZE, text.length);
    const paragraph = limit < text.length ? text.lastIndexOf('\n\n', limit) : -1;
    const end = paragraph >= start + WINDOW_SIZE / 2 ? paragraph + 2 : limit;
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

function asObject(raw: string): Record<string, unknown> {
  const value = extractJsonObject(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new EditorialHold('The editor returned an invalid assessment.');
  return value as Record<string, unknown>;
}

const words = (text: string) => text.trim().split(/\s+/).filter(Boolean).length;

class FindingCorrection extends EditorialHold {}

function findings(value: unknown, sources: Map<number, string>, defaultOrder?: number, excerpts?: Map<number, string[]>): Finding[] {
  if (!Array.isArray(value) || value.length > 12) throw new EditorialHold('The editor returned an invalid list of findings.');
  return value.map((item) => {
    const { section, quote, excerpt, problem, direction } = (item || {}) as Record<string, unknown>;
    const order = defaultOrder ?? Number(section) - 1;
    const content = sources.get(order);
    const validQuote = typeof quote === 'string' && quote.trim() && quote.length <= 2000 && content?.includes(quote);
    const anchor = validQuote ? quote : typeof excerpt === 'number' && Number.isInteger(excerpt) && excerpt >= 1
      ? excerpts?.get(order)?.[excerpt - 1] : undefined;
    if (!anchor?.trim() || !content?.includes(anchor)
      || typeof problem !== 'string' || !problem.trim() || typeof direction !== 'string' || !direction.trim()) {
      throw new FindingCorrection('The editor returned a finding without a verifiable passage. The draft was held for another review.');
    }
    return { order, quote: anchor, problem, direction };
  });
}

async function readFindings(complete: Completion, prompt: string, sources: Map<number, string>, order?: number, excerpts?: Map<number, string[]>) {
  const parse = (review: Record<string, unknown>) => ({
    review,
    findings: findings(review.findings, sources, order, excerpts),
  });
  const review = asObject(await complete(prompt));
  try {
    return parse(review);
  } catch (error) {
    if (!(error instanceof FindingCorrection)) throw error;
    return parse(asObject(await complete(`${prompt}

FINDING CORRECTION: The previous assessment had a finding without a verifiable passage or a specific problem and repair. Return the complete assessment again in the same JSON format. Preserve material findings that the supplied text supports. Copy each quote as a short, exact, contiguous span from the supplied passage or from an excerpt for the stated section. Keep its punctuation and spacing.${excerpts ? ' If you cannot copy the quote exactly, give only the matching section and excerpt numbers for the anchor.' : ''} Omit a finding if you cannot ground it in the supplied text.
PREVIOUS FINDINGS: ${JSON.stringify(review.findings)}`)));
  }
}

const editorialStandard = `Judge how the writing works. Quote flaws a reader could point to. Check for duplicated or formulaic prose, generic images, identical character voices, explicit explanation of subtext, and empty scene turns. Distinguish intentional repetition, idiolect and formal experiments from accidental patterns. Only flag material problems. Do not guess who wrote the text.`;

function signals(text: string) {
  return scanProse(text).slice(0, 18).map(({ kind, excerpt }) => ({ kind, excerpt: excerpt.slice(0, 180) }));
}

function severeRepetition(chapters: Chapter[], ignoreNumbers: boolean): Finding[] {
  const result: Finding[] = [];
  for (const chapter of chapters) {
    const counts = new Map<string, { quote: string; repeats: number }>();
    for (const { kind, excerpt } of scanProse(chapter.content || '', { ignoreNumbers })) {
      if (kind !== 'repeated-sentence') continue;
      const key = normaliseSentence(excerpt, ignoreNumbers);
      const matches = counts.get(key);
      if (matches) matches.repeats++;
      else counts.set(key, { quote: excerpt, repeats: 1 });
    }
    for (const { quote, repeats } of counts.values()) {
      if (repeats < 3 || repeats * words(quote) < words(chapter.content || '') * 0.08) continue;
      result.push({ order: chapter.order, quote, problem: 'One sentence pattern occupies a substantial share of the section through repetition.',
        direction: 'Keep intended echoes and replace copy-like repetition with specific action or progression. Use a unique surrounding passage as the patch anchor.' });
      break;
    }
  }
  return result;
}

async function readManuscript(
  chapters: Chapter[], brief: string, mode: string, complete: Completion, onStage: (stage: string) => void,
  cache: ReadingCache, retained: Map<number, RetainedSection>,
): Promise<{ issues: Finding[]; readings: Reading[] }> {
  const nonfiction = ['nonfiction', 'essay'].includes(mode);
  const standard = nonfiction
    ? 'Check for duplicated or formulaic prose, vague claims, generic examples, needless explanation and sections that fail to advance the argument. Respect intentional repetition and the author’s register. Use the supplied text as evidence. Do not guess who wrote it.'
    : editorialStandard;
  const sources = new Map(chapters.map((chapter) => [chapter.order, chapter.content || '']));
  const passages = chapters.flatMap((chapter) => windows(chapter.content || '').map((text, index) =>
    ({ chapter, text, key: `${chapter.order}:${index}` })));
  const pending = passages.filter(({ key, text }) => cache.get(key)?.text !== text);
  for (let index = 0; index < pending.length; index += CONCURRENCY) {
    const batch = pending.slice(index, index + CONCURRENCY);
    onStage(`read:${index + 1}/${pending.length}`);
    await Promise.all(batch.map(async ({ chapter, text, key }) => {
      const { review, findings: grounded } = await readFindings(complete, `CASPA SECTION EDITOR
${standard}
BOOK FORMAT: ${mode}
BOOK BRIEF: ${brief}
SECTION ${chapter.order + 1}: ${chapter.title}
The focus is what is on the page. ${nonfiction ? 'Summarise the argument, concrete support and questions raised or answered in this passage.' : 'Summarise the action, viewpoint, voice, character choices, and threads set up or paid off in this passage.'}
Return JSON only: {"summary":"what actually happens, in at most 100 words","findings":[{"quote":"verbatim passage","problem":"specific problem","direction":"specific repair"}]}. Use an empty findings array when there are no material problems.
PATTERN SIGNALS: ${JSON.stringify(signals(text))}
PASSAGE:
${text}`, new Map([[chapter.order, text]]), chapter.order);
      if (typeof review.summary !== 'string' || !review.summary.trim() || review.summary.length > 1800) {
        throw new EditorialHold('A section review did not describe what is on the page.');
      }
      cache.set(key, { text, reading: { order: chapter.order, summary: review.summary, findings: grounded } });
    }));
  }
  const readings = passages.map(({ key }) => cache.get(key)!.reading);

  onStage('whole-manuscript');
  const sections = chapters.map((chapter) => {
    const text = chapter.content || '';
    const middle = Math.floor(text.length / 2);
    return {
      section: chapter.order + 1,
      title: chapter.title,
      intention: chapter.summary,
      readings: readings.filter((reading) => reading.order === chapter.order).map((reading) => reading.summary),
      excerpts: [text.slice(0, 600), text.slice(middle, middle + 480), text.slice(-900)]
        .map((excerpt, index) => ({ excerpt: index + 1, text: excerpt.trim() })),
    };
  });
  const { findings: bookFindings } = await readFindings(complete, `CASPA WHOLE-BOOK EDITOR
${standard}
BOOK FORMAT: ${mode}
${nonfiction ? 'Check that the complete reading sequence develops the argument without contradictory claims, repeated sections or questions left unanswered.' : 'Check the complete reading sequence for cumulative tension, changes in character or viewpoint, continuity, duplicated beats, abandoned promises, and an ending that follows from the book.'} Use the actual readings alongside the plan. An open ending can be deliberate. Identify a repairable section and anchor each material finding in a verbatim excerpt supplied for that section. For a missing event, anchor it where the event should be prepared, resolved, or shown.
Return JSON only: {"findings":[{"section":1,"excerpt":1,"quote":"short verbatim span from this excerpt","problem":"specific inconsistency or weakness","direction":"specific repair"}]}. Use the numbered excerpt that actually supports each finding. If you cannot copy the quote exactly, omit the quote field and keep the section and excerpt numbers. Use an empty findings array when no material issue remains.
AUTHOR BRIEF: ${brief}
${retained.size ? `SECTIONS KEPT IN THEIR ORIGINAL WORDING: ${JSON.stringify([...retained.values()])}
Read across these sections and their neighbours. Decide whether the original creates a material problem for the whole book. A failed edit or a preference for smoother phrasing is not itself a problem. Any remaining material problem must be supported by the supplied excerpts.` : ''}
SECTIONS IN READING ORDER:
${JSON.stringify(sections)}`, sources, undefined, new Map(sections.map(({ section, excerpts }) =>
    [section - 1, excerpts.map(({ text }) => text)])));
  return { issues: [...bookFindings, ...readings.flatMap((reading) => retained.has(reading.order) ? [] : reading.findings),
    ...severeRepetition(chapters, !nonfiction)], readings };
}

class RepairCorrection extends EditorialHold {
  constructor(message: string, readonly instructions: string) {
    super(message);
  }
}

function splice(text: string, changes: unknown, related: Finding[], section: number) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 12) {
    throw new EditorialHold(`The editor supplied no usable repairs for section ${section}.`);
  }
  const edits: { start: number; end: number; after: string }[] = [];
  for (const change of changes) {
    const { before, after } = (change || {}) as Record<string, unknown>;
    if (typeof before !== 'string' || typeof after !== 'string' || !before.trim()) {
      throw new EditorialHold(`The editor returned an invalid repair for section ${section}.`);
    }
    if (before === after) continue;
    if (before.length > 2500 || after.length > 4500 || /^(?:#{1,3}\s+|chapter\s+\d+)/im.test(after)) {
      throw new EditorialHold(`The editor returned an invalid repair for section ${section}.`);
    }
    if (!related.some(({ quote }) => before.includes(quote))) {
      throw new RepairCorrection(
        `A repair in section ${section} does not include a flagged passage.`,
        'The previous batch included an unflagged edit. Drop that edit and return only changes to the exact passages in FINDINGS. Every before value must include its finding quote verbatim.',
      );
    }
    const start = text.indexOf(before);
    if (start < 0 || text.indexOf(before, start + 1) !== -1) {
      throw new EditorialHold(`A repair anchor in section ${section} is missing or ambiguous.`);
    }
    edits.push({ start, end: start + before.length, after });
  }
  if (!edits.length) {
    throw new EditorialHold(`The editor supplied no usable repairs for section ${section}.`);
  }
  edits.sort((a, b) => b.start - a.start);

  let revised = text;
  let boundary = text.length;
  for (const [index, edit] of edits.entries()) {
    if (edit.end > boundary) {
      const previous = edits[index - 1];
      const passage = text.slice(edit.start, Math.max(edit.end, previous.end));
      throw new RepairCorrection(
        `Repairs in section ${section} overlap.`,
        `The previous patch batch contained overlapping anchors. Use a single exact replacement for the affected passage below. Keep unrelated changes separate and use the original section above.\nOVERLAPPING SOURCE: ${JSON.stringify(passage)}`,
      );
    }
    revised = revised.slice(0, edit.start) + edit.after + revised.slice(edit.end);
    boundary = edit.start;
  }
  if (!revised.trim() || words(revised) < words(text) * 0.85 || words(revised) > words(text) * 1.25) {
    throw new EditorialHold(`The proposed changes to section ${section} alter too much of the draft.`);
  }
  return {
    content: revised,
    edits: edits.map(({ start, end, after }) => ({
      before: text.slice(start, end),
      after,
      preceding: text.slice(Math.max(0, start - 500), start),
      following: text.slice(end, end + 500),
    })),
  };
}

async function reviewPreservation(
  complete: Completion, brief: string, mode: string, section: string,
  context: { section: number; summary: string }[],
  edits: ReturnType<typeof splice>['edits'],
): Promise<{ before: string; after: string; quote: string; reason: string }[]> {
  const verdict = asObject(await complete(`CASPA EDIT PRESERVATION REVIEW
Take a fresh editorial reading of these actual changes. Prioritise the author's brief. For each change, compare what a reader can infer before and after, including the surrounding text. Reject loss or distortion of character motivation, practical stakes, relationship pressure, plot causality, distinctive voice, or the setup and payoff of a turn. For nonfiction, check meaning, qualifications, facts, quotations and attribution. Accept equivalent meaning conveyed through action, image or dialogue. A shorter or smoother passage is no justification for a loss. Reject invented events, motives or biographical details, or replacing a distinctive observation with generic wording. An explanation can be removed when the same meaning remains apparent in the action or dialogue.
Return JSON only: {"accepted":true,"losses":[]} when nothing essential was lost. Otherwise return {"accepted":false,"losses":[{"edit":1,"quote":"exact words from that edit's before text","reason":"what essential meaning was lost and why it matters"}]}. Number edits from 1.
BOOK FORMAT: ${mode}
BOOK BRIEF: ${brief}
SECTION: ${section}
RELATED SECTIONS: ${JSON.stringify(context)}
CHANGES: ${JSON.stringify(edits)}`));
  if (verdict.accepted === true && Array.isArray(verdict.losses) && verdict.losses.length === 0) return [];
  if (verdict.accepted !== false || !Array.isArray(verdict.losses) || !verdict.losses.length || verdict.losses.length > 12) {
    throw new EditorialHold('The preservation reviewer returned an invalid verdict.');
  }
  return verdict.losses.map((item) => {
    const { edit, quote, reason } = (item || {}) as Record<string, unknown>;
    if (typeof edit !== 'number' || !Number.isInteger(edit) || typeof quote !== 'string' || !quote.trim()
      || !edits[edit - 1]?.before.includes(quote) || typeof reason !== 'string' || !reason.trim()) {
      throw new EditorialHold('The preservation reviewer returned an ungrounded verdict.');
    }
    const { before, after } = edits[edit - 1];
    return { before, after, quote, reason };
  });
}

export async function editFullBook(
  initial: Chapter[], brief: string, mode: string, complete: Completion,
  onStage: (stage: string) => void,
  onRevision: (chapters: Chapter[], passagesRevised: number) => void,
  previouslyRevised = 0,
): Promise<{ chapters: Chapter[]; report: EditorialReport }> {
  let chapters = initial;
  let passagesRevised = previouslyRevised;
  const cache: ReadingCache = new Map();
  const retained = new Map<number, RetainedSection>();
  if (!chapters.length || chapters.some((chapter) => !chapter.content?.trim())) {
    throw new EditorialHold('A section is still missing. The manuscript was held.');
  }
  for (let round = 0; round <= REVISION_ROUNDS; round++) {
    const { issues, readings } = await readManuscript(chapters, brief, mode, complete, onStage, cache, retained);
    if (!issues.length) {
      const sectionsRetained = chapters.filter(({ order }) => retained.has(order)).map(({ order }) => order + 1);
      return { chapters, report: { status: 'passed', sectionsReviewed: chapters.length, passagesRevised,
        ...(sectionsRetained.length ? { sectionsRetained } : {}) } };
    }
    const affected = chapters.filter((chapter) => !retained.has(chapter.order) && issues.some((issue) => issue.order === chapter.order));
    if (round === REVISION_ROUNDS || !affected.length) {
      const sections = [...new Set(issues.map(({ order }) => order + 1))].slice(0, 8).join(', ');
      throw new EditorialHold(`Material editorial issues remain in section(s) ${sections}. The manuscript was held for another review.`);
    }

    for (let index = 0; index < affected.length; index += CONCURRENCY) {
      onStage(`revise:${index + 1}/${affected.length}`);
      const batch = await Promise.all(affected.slice(index, index + CONCURRENCY).map(async (chapter) => {
        const text = chapter.content!;
        const related = issues.filter(({ order }) => order === chapter.order).slice(0, 12);
        const context = readings.filter(({ order }) => order !== chapter.order
          && (Math.abs(order - chapter.order) === 1 || order === chapters[0].order || order === chapters.at(-1)?.order))
          .map(({ order, summary }) => ({ section: order + 1, summary }));
        const neighbours = chapters.filter(({ order }) => Math.abs(order - chapter.order) === 1)
          .map(({ order, content }) => ({ section: order + 1, text: order < chapter.order
            ? content!.slice(-900) : content!.slice(0, 900) }));
        const prompt = `CASPA PASSAGE EDITOR
BOOK FORMAT: ${mode}
BOOK BRIEF: ${brief}
SECTION ${chapter.order + 1}: ${chapter.title}
Repair the findings below with the smallest effective changes. Preserve voice, point of view, distinctive imagery, established facts and continuity. For each proposed edit, use the exact finding quote as the anchor wherever possible. Extend it only to make the match unique or repair a sentence boundary. Do not edit unflagged material. Keep distinctive jokes, imagery and character observations unless a finding specifically establishes why they need changing. Do not invent events or background details. Keep dialogue in character. Preserve citations and quoted source material. Do not add factual claims, named sources or citations. Avoid generic embellishment or padding.
Return JSON only: {"patches":[{"before":"exact unique span in this section","after":"replacement prose"}]}. Omit unchanged passages from the patches array. Leave unrelated prose byte for byte intact. If an exact anchor occurs more than once, extend it to a unique surrounding passage. Use one replacement for each affected passage. Anchors must never overlap.
ACTUAL READINGS FROM RELATED SECTIONS: ${JSON.stringify(context)}
ADJACENT SCENE TEXT: ${JSON.stringify(neighbours)}
FINDINGS: ${JSON.stringify(related)}
SECTION TEXT:
${text}`;
        try {
          let feedback: Awaited<ReturnType<typeof reviewPreservation>> = [];
          let correction: RepairCorrection | undefined;
          for (let reviewed = 0; reviewed < 2;) {
            const instructions = [prompt];
            if (feedback.length) {
              instructions.push(`PRESERVATION FEEDBACK ON THE REJECTED EDIT: ${JSON.stringify(feedback)}
Retry against the original section above. The after value shows exactly what failed. Do not repeat that replacement. Preserve the meaning stated in the reason while repairing the finding. Omit the patch if you cannot make an improvement that preserves that meaning.`);
            }
            if (correction) instructions.push(correction.instructions);
            const { patches } = asObject(await complete(instructions.join('\n\n')));
            let candidate: ReturnType<typeof splice>;
            try {
              candidate = splice(text, patches, related, chapter.order + 1);
              if (candidate.edits.some(({ before, after }) => feedback.some((loss) => loss.before === before && loss.after === after))) {
                throw new RepairCorrection(
                  `The editor repeated a rejected repair in section ${chapter.order + 1}.`,
                  'The last batch repeated a replacement rejected in PRESERVATION FEEDBACK. Return a different edit that addresses the stated loss, or omit that replacement.',
                );
              }
            } catch (error) {
              if (!(error instanceof RepairCorrection) || correction) throw error;
              correction = error;
              continue;
            }
            const { content, edits } = candidate;
            feedback = await reviewPreservation(complete, brief, mode, chapter.title, context, edits);
            reviewed++;
            if (!feedback.length) {
              return { chapter: { ...chapter, content, wordCount: words(content), updatedAt: Date.now() }, count: edits.length };
            }
          }
          throw new EditorialHold(`The rewrite still loses essential meaning in section ${chapter.order + 1}. The original passage was kept.`);
        } catch (error) {
          if (!(error instanceof EditorialHold)) throw error;
          retained.set(chapter.order, { section: chapter.order + 1, reason: error.message, findings: related });
          return { chapter, count: 0 };
        }
      }));
      const replacements = new Map(batch.map((entry) => [entry.chapter.order, entry.chapter]));
      chapters = chapters.map((chapter) => replacements.get(chapter.order) || chapter);
      passagesRevised += batch.reduce((count, entry) => count + entry.count, 0);
      if (batch.some(({ count }) => count > 0)) onRevision(chapters, passagesRevised);
    }
  }
  throw new EditorialHold('The editorial assessment could not finish.');
}
