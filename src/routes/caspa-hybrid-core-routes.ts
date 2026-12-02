import express, { type ErrorRequestHandler, type Request, type Response } from 'express';
import { createHash } from 'node:crypto';
import { requestUser, requireOperator } from '../middleware/authenticatedUser';
import { getBuildStamp } from '../services/buildInfoService';
import { queueServerCommission } from '../services/serverCommissionJobService';
import {
  acceptDraftPreview,
  acceptRebuildChange,
  createDraftPreview,
  createManuscriptVersion,
  getAuditEvents,
  getOwnedProject,
  isHybridConflictError,
  latestDiagnosis,
  latestWorkshopCritique,
  latestDraftPreview,
  latestRebuildPlan,
  getManuscriptVersion,
  latestManuscriptVersion,
  manuscriptFromLegacyState,
  listManuscriptVersionSummaries,
  migrateOwnedProjects,
  rejectDraftPreview,
  rejectRebuildChange,
  runExportPreflight,
  saveDiagnosis,
  saveWorkshopCritique,
  saveRebuildPlan,
  exportableManuscript,
  workspaceSnapshot,
} from '../services/hybridCoreRepository';
import { authorialVoiceForMode, callServerAi } from '../services/serverAiHelper';
import { scanProse } from '../lib/caspa-editorial-quality';
import { engineRulesForMode, type NovelWriteProMode } from '../services/literary/novelWritePro';
import { assertJobBoundToProject, bindJobToProject, getUserJob, jobSummary, listUserJobs } from '../services/jobQueueService';
import { getProject, updateProject } from '../services/projectRepository';
import { hasChapterHeading, parseChapterIndex, pickWorkshopManuscript, selectRebuildChapter, splitManuscript, splitRebuildChapters } from '../services/workspaceRebuild';
import { buildWorkshopCouncilPrompt, buildWorkshopDiagnosisPrompt, extractJsonObject, normalizeWorkshopCouncil, normalizeWorkshopDiagnosis } from '../services/workspaceCouncil';
import { mergeWorkspaceArtefacts } from '../services/workspaceProjectBridge';
import { getDoctorSnapshot } from '../services/doctorService';

const router = express.Router();

function asyncRoute(method: 'get' | 'post', path: string, handler: (req: Request, res: Response) => Promise<unknown>) {
  router[method](path, (req, res, next) => {
    void handler(req, res).catch(next);
  });
}

router.get('/build', (_req, res) => {
  return res.json({ success: true, data: { stamp: getBuildStamp() } });
});

router.get('/me', (_req, res) => {
  return res.json({ success: true, data: { id: requestUser(res).id } });
});

router.get('/doctor', requireOperator);
asyncRoute('get', '/doctor', async (_req, res) => {
  return res.json({ success: true, data: await getDoctorSnapshot() });
});

asyncRoute('get', '/projects/:projectId/versions', async (req, res) => {
  const versions = await listManuscriptVersionSummaries(requestUser(res).id, req.params.projectId);
  return res.json({ success: true, data: { versions } });
});

asyncRoute('get', '/projects/:projectId/versions/latest', async (req, res) => {
  const version = await latestManuscriptVersion(requestUser(res).id, req.params.projectId);
  return version
    ? res.json({ success: true, data: version })
    : res.status(404).json({ success: false, message: 'No immutable version has been saved yet.' });
});

asyncRoute('get', '/projects/:projectId/versions/:versionId', async (req, res) => {
  const version = await getManuscriptVersion(requestUser(res).id, req.params.projectId, req.params.versionId);
  return version
    ? res.json({ success: true, data: version })
    : res.status(404).json({ success: false, message: 'Version not found.' });
});

asyncRoute('post', '/projects/:projectId/versions', async (req, res) => {
  const content = String(req.body?.content || '');
  const name = String(req.body?.name || '').trim();
  if (!name || !content.trim() || content.length > 4_000_000) {
    return res.status(400).json({ success: false, message: 'A version name and manuscript are required.' });
  }
  const expectedRaw = req.body?.expectedSourceVersionId ?? req.body?.sourceVersionId;
  const expectedSourceVersionId = expectedRaw === undefined || expectedRaw === null || expectedRaw === ''
    ? null
    : String(expectedRaw);
  try {
    const version = await createManuscriptVersion(requestUser(res).id, req.params.projectId, {
      name,
      content,
      trigger: String(req.body?.trigger || 'manual-save').slice(0, 80),
      sourceVersionId: req.body?.sourceVersionId ? String(req.body.sourceVersionId) : expectedSourceVersionId,
      expectedSourceVersionId,
    });
    if (!version) return res.status(404).json({ success: false, message: 'Project not found.' });
    return res.status(201).json({ success: true, data: version });
  } catch (error) {
    if (isHybridConflictError(error)) {
      return res.status(409).json({ success: false, message: error.message, code: error.code });
    }
    throw error;
  }
});

asyncRoute('get', '/projects/:projectId/audit', async (req, res) => {
  const events = await getAuditEvents(requestUser(res).id, req.params.projectId);
  return res.json({ success: true, data: { events } });
});

asyncRoute('post', '/migration/import-legacy', async (_req, res) => {
  const result = await migrateOwnedProjects(requestUser(res).id);
  return res.json({ success: true, data: result });
});

function parseJson(text: string): any {
  return extractJsonObject(text);
}

asyncRoute('get', '/projects/:projectId/draft-preview', async (req, res) => {
  return res.json({ success: true, data: await latestDraftPreview(requestUser(res).id, req.params.projectId) });
});

asyncRoute('post', '/projects/:projectId/draft-preview', async (req, res) => {
  const user = requestUser(res);
  const project = await getOwnedProject(user.id, req.params.projectId);
  if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
  const chapterTitle = String(req.body?.chapterTitle || '').trim().slice(0, 240);
  const requestedWords = Number(req.body?.targetWords ?? 1200);
  const targetWords = Math.max(250, Math.min(6000, Math.floor(requestedWords)));
  if (!chapterTitle || /[\r\n]/.test(chapterTitle) || !Number.isFinite(requestedWords)) {
    return res.status(400).json({ success: false, message: 'A single-line chapter title and a valid word target are required.' });
  }
  const latest = await latestManuscriptVersion(user.id, project.id);
  const legacy = manuscriptFromLegacyState(project.state);
  if (!latest && legacy.trim()) {
    return res.status(409).json({ success: false, message: 'Save the existing manuscript as a version before drafting.' });
  }
  const source = latest?.content || '';
  const mode = req.body?.mode ?? (source.trim() ? 'append' : 'opening');
  if (!['opening', 'append', 'replace'].includes(mode) || (mode === 'opening' && source.trim())) {
    return res.status(400).json({ success: false, message: 'Choose an opening for a blank page or continue the saved manuscript.' });
  }
  const outline = String(req.body?.outline || '').slice(0, 4000);
  const exclusions = String(req.body?.exclusions || '').slice(0, 2000);
  const brief = project.state?.brief || {};
  const prompt = `You are Caspa, a precise literary collaborator. Return only chapter body prose, without a title or commentary.
Project: ${project.title}
Mode: ${project.mode}
Operation: ${mode}
Chapter title: ${chapterTitle}
Target: approximately ${targetWords} words
Author's premise: ${String(brief.idea || project.state?.hybrid?.startingIdea || '').slice(0, 4000)}
Tone: ${String(brief.tone || '').slice(0, 1000)}
Outline: ${outline || 'Use the established dramatic trajectory.'}
Voice notes: ${String(req.body?.voiceNotes || 'Preserve the manuscript voice.').slice(0, 2000)}
Exclusions: ${exclusions || 'None specified.'}

Established manuscript context (most recent material):
${source.slice(-28_000)}

Write the requested chapter now. Preserve established facts, voice, names, chronology and unresolved tensions. Give the viewpoint character an immediate want, credible pressure and a consequential turn. For nonfiction, develop the argument through sourced specifics and separate evidence from inference.`;
  let prose: string;
  try {
    prose = (await callServerAi(prompt, false, { maxTokens: Math.min(8000, Math.ceil(targetWords * 1.7)), timeoutMs: 180_000, authorialVoice: authorialVoiceForMode(project.mode) })).trim();
  } catch {
    return res.status(502).json({ success: false, message: 'The writing provider could not produce a draft. Your manuscript is unchanged.' });
  }
  if (!prose || hasChapterHeading(prose)) {
    return res.status(502).json({ success: false, message: 'The provider did not return chapter body prose. Your manuscript is unchanged.' });
  }
  const reviewPrompt = `Review the candidate against the established context. Return ONLY JSON:
{"approved":true,"violations":[],"summary":"..."}
Reject concrete contradictions, exclusion breaches, identity changes or chronology errors.
AUTHOR'S PREMISE: ${String(brief.idea || '').slice(0, 4000)}
EXCLUSIONS: ${exclusions || 'None specified.'}
CONTEXT:\n${source.slice(-18_000)}\n\nCANDIDATE:\n${prose.slice(0, 24_000)}`;
  let review: { approved?: boolean; violations?: unknown[]; summary?: string } | null = null;
  try {
    const result = parseJson(await callServerAi(reviewPrompt, true, { maxTokens: 700, timeoutMs: 90_000, authorialVoice: 'none' }));
    if (typeof result?.approved === 'boolean' && Array.isArray(result.violations)) review = result;
  } catch { /* The preview will disclose that the review is unavailable. */ }
  if (review && (!review.approved || review.violations?.length)) {
    return res.status(422).json({ success: false, message: 'The draft was withheld because the continuity review flagged a conflict.', data: { violations: review.violations || [] } });
  }
  const preview = await createDraftPreview(user.id, project.id, {
    sourceVersionId: latest?.id || null,
    mode,
    chapterTitle,
    content: prose,
    grounding: { summary: review ? String(review.summary || 'Continuity review completed.') : 'Continuity review unavailable. Check the preview against your manuscript before accepting.', targetWords, outline },
  });
  return res.status(201).json({ success: true, data: preview });
});

asyncRoute('post', '/draft-previews/:previewId/reject', async (req, res) => {
  const rejected = await rejectDraftPreview(requestUser(res).id, req.params.previewId);
  return rejected ? res.json({ success: true }) : res.status(409).json({ success: false, message: 'Preview is no longer awaiting review.' });
});

asyncRoute('post', '/draft-previews/:previewId/accept', async (req, res) => {
  if (req.body?.authorConfirmed !== true) return res.status(400).json({ success: false, message: 'Explicit author confirmation is required.' });
  try {
    const version = await acceptDraftPreview(requestUser(res).id, req.params.previewId);
    return version ? res.json({ success: true, data: version }) : res.status(409).json({ success: false, message: 'Preview is stale, rejected or already accepted.' });
  } catch (error) {
    if (isHybridConflictError(error)) {
      return res.status(409).json({ success: false, message: error.message, code: error.code });
    }
    throw error;
  }
});

asyncRoute('get', '/projects/:projectId/diagnosis', async (req, res) => {
  return res.json({ success: true, data: await latestDiagnosis(requestUser(res).id, req.params.projectId) });
});

asyncRoute('post', '/projects/:projectId/diagnosis', async (req, res) => {
  const user = requestUser(res);
  const project = await getOwnedProject(user.id, req.params.projectId);
  if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
  const latest = await latestManuscriptVersion(user.id, project.id);
  const manuscript = pickWorkshopManuscript(
    req.body?.manuscript,
    latest?.content,
    project.state?.commission?.artefact,
    project.state?.manuscriptSource,
    project.state?.whitePage,
  );
  if (!manuscript) return res.status(400).json({ success: false, message: 'Write on the page first. Diagnosis reads what you can see, and does not change it.' });
  let diagnosis;
  try {
    diagnosis = normalizeWorkshopDiagnosis(parseJson(await callServerAi(
      buildWorkshopDiagnosisPrompt({ title: project.title, mode: project.mode, manuscript }),
      true,
      { maxTokens: 3500, timeoutMs: 180_000, authorialVoice: 'none' },
    )));
  } catch {
    return res.status(502).json({ success: false, message: 'Workshop could not complete the diagnosis. The manuscript is unchanged.' });
  }
  if (!diagnosis.summary && !diagnosis.findings.length) {
    return res.status(502).json({ success: false, message: 'Workshop returned an empty diagnosis. The page is unchanged — try again.' });
  }
  const saved = await saveDiagnosis(user.id, project.id, {
    versionId: latest?.id || null,
    summary: diagnosis.summary || 'Diagnosis completed.',
    findings: diagnosis.findings,
  });
  return res.status(201).json({ success: true, data: saved });
});

asyncRoute('get', '/projects/:projectId/critique', async (req, res) => {
  return res.json({ success: true, data: await latestWorkshopCritique(requestUser(res).id, req.params.projectId) });
});

asyncRoute('post', '/projects/:projectId/critique', async (req, res) => {
  const user = requestUser(res);
  const project = await getOwnedProject(user.id, req.params.projectId);
  if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
  const latest = await latestManuscriptVersion(user.id, project.id);
  const manuscript = pickWorkshopManuscript(
    req.body?.manuscript,
    latest?.content,
    project.state?.commission?.artefact,
    project.state?.manuscriptSource,
    project.state?.whitePage,
  );
  if (!manuscript) return res.status(400).json({ success: false, message: 'Write on the page first. The critics read what you can see, and do not change it.' });
  let council;
  try {
    council = normalizeWorkshopCouncil(parseJson(await callServerAi(
      buildWorkshopCouncilPrompt({ title: project.title, mode: project.mode, manuscript }),
      true,
      { maxTokens: 3500, timeoutMs: 180_000, authorialVoice: 'none' },
    )));
  } catch {
    return res.status(502).json({ success: false, message: 'The critics could not finish. The page is unchanged — try again.' });
  }
  if (!council.summary && !council.critics.length) {
    return res.status(502).json({ success: false, message: 'The critics returned an empty report. The page is unchanged — try again.' });
  }
  const saved = await saveWorkshopCritique(user.id, project.id, {
    versionId: latest?.id || null,
    summary: council.summary || 'The council has spoken.',
    critics: council.critics,
  });
  return res.status(201).json({ success: true, data: saved });
});

function fullBookKey(projectId: string) {
  return `full-book:${projectId}`;
}

function findFullBookJob(userId: string, projectId: string) {
  return listUserJobs(userId, 100, projectId).find((job) => job.idempotencyKey === fullBookKey(projectId));
}

asyncRoute('get', '/projects/:projectId/full-book', async (req, res) => {
  const user = requestUser(res);
  const project = await getOwnedProject(user.id, req.params.projectId);
  if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
  const job = findFullBookJob(user.id, project.id);
  return res.json({ success: true, data: job ? jobSummary(job) : null });
});

asyncRoute('post', '/projects/:projectId/full-book', async (req, res) => {
  const user = requestUser(res);
  const project = await getOwnedProject(user.id, req.params.projectId);
  if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
  const existing = findFullBookJob(user.id, project.id);
  if (existing) return res.status(200).json({ success: true, data: jobSummary(existing) });

  const latest = await latestManuscriptVersion(user.id, project.id);
  if (latest || manuscriptFromLegacyState(project.state).trim()) {
    return res.status(409).json({ success: false, message: 'Use a blank project to build a full book from a brief. This project already has a manuscript.' });
  }
  const saved = project.state?.brief || {};
  const idea = String(saved.idea || project.state?.hybrid?.startingIdea || '').trim();
  const target = saved.targetWordCount;
  if (idea.length < 8 || (target !== undefined && (!Number.isInteger(target) || target < 500 || target > 120_000))) {
    return res.status(400).json({ success: false, message: 'Add a project brief and choose a target between 500 and 120,000 words.' });
  }
  const id = queueServerCommission({
    brief: {
      title: project.title, mode: project.mode, idea, targetWordCount: target,
      tone: String(saved.tone || '').slice(0, 2000), audience: String(saved.audience || '').slice(0, 500),
      writingNotes: String(saved.writingNotes || '').slice(0, 2500), output: String(saved.output || ''),
    },
    chapters: [],
    diagnosis: { verdict: '', inputType: 'plan', wordCount: 0, chapterCount: 0, viabilityScore: 0, suggestRebuild: false, recommendations: [], chapterSummaries: [], editorNotes: '' },
    selectedRecommendationIds: [],
    scope: { type: 'whole' },
    fromBrief: true,
  }, { projectId: project.id, idempotencyKey: fullBookKey(project.id) });
  const queued = getUserJob(user.id, id);
  if (!queued) return res.status(500).json({ success: false, message: 'Could not locate the queued book.' });
  return res.status(202).json({ success: true, data: jobSummary(queued) });
});

asyncRoute('post', '/projects/:projectId/recover-job/:jobId', async (req, res) => {
  const user = requestUser(res);
  const job = getUserJob(user.id, req.params.jobId);
  if (!job) return res.status(404).json({ success: false, message: 'Job not found.' });
  if (job.status !== 'complete') return res.status(409).json({ success: false, message: 'Only a completed job can become a manuscript version.' });
  try {
    assertJobBoundToProject(job, req.params.projectId);
  } catch (error) {
    return res.status(409).json({
      success: false,
      message: error instanceof Error ? error.message : 'This job does not belong to the open project.',
      code: 'JOB_PROJECT_MISMATCH',
    });
  }
  const result = job.result as any;
  const fullBook = job.idempotencyKey === fullBookKey(req.params.projectId);
  if (fullBook && (result?.fullBook !== true || req.body?.authorConfirmed !== true)) {
    return res.status(409).json({ success: false, message: 'Review the complete manuscript before confirming you want to keep it.' });
  }
  const content = String(result?.artefact || result?.finalText || '');
  if (!content.trim()) return res.status(409).json({ success: false, message: 'The completed job has no manuscript payload.' });
  const summaries = await listManuscriptVersionSummaries(user.id, req.params.projectId);
  const duplicate = summaries.find((version) => version?.checksum === manuscriptHash(content));
  if (duplicate) {
    const existing = await getManuscriptVersion(user.id, req.params.projectId, duplicate.id);
    return res.json({ success: true, data: existing || duplicate, duplicate: true });
  }
  const latest = await latestManuscriptVersion(user.id, req.params.projectId);
  try {
    const version = await createManuscriptVersion(user.id, req.params.projectId, {
      name: fullBook ? 'Full book draft' : `Recovered Finish run · ${new Date(job.updatedAt).toLocaleString('en-GB')}`,
      trigger: fullBook ? 'full-book-accepted' : 'finish-job-recovery',
      content,
      sourceVersionId: fullBook ? null : latest?.id || null,
      expectedSourceVersionId: fullBook ? null : latest?.id || null,
    });
    return version ? res.status(201).json({ success: true, data: version }) : res.status(404).json({ success: false, message: 'Project not found.' });
  } catch (error) {
    if (isHybridConflictError(error)) {
      return res.status(409).json({ success: false, message: error.message, code: error.code });
    }
    throw error;
  }
});

asyncRoute('post', '/projects/:projectId/jobs/:jobId/assign', async (req, res) => {
  if (req.body?.authorConfirmed !== true) {
    return res.status(400).json({ success: false, message: 'Explicit assignment to this project is required.' });
  }
  const user = requestUser(res);
  const project = await getOwnedProject(user.id, req.params.projectId);
  if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
  const job = getUserJob(user.id, req.params.jobId);
  if (!job) return res.status(404).json({ success: false, message: 'Job not found.' });
  try {
    const assigned = bindJobToProject(job.id, project.id);
    return res.json({ success: true, data: jobSummary(assigned) });
  } catch (error) {
    const code = (error as { code?: string }).code || 'JOB_PROJECT_MISMATCH';
    return res.status(409).json({
      success: false,
      message: error instanceof Error ? error.message : 'Could not assign that job.',
      code,
    });
  }
});

asyncRoute('post', '/projects/:projectId/export-preflight', async (req, res) => {
  const preflight = await runExportPreflight(requestUser(res).id, req.params.projectId);
  return preflight
    ? res.json({ success: true, data: preflight })
    : res.status(404).json({ success: false, message: 'Save an immutable manuscript version before publishing.' });
});

asyncRoute('get', '/projects/:projectId/export.txt', async (req, res) => {
  const exported = await exportableManuscript(requestUser(res).id, req.params.projectId);
  if (!exported) return res.status(409).type('text/plain').send('A passing export preflight is required for the current version.');
  const filename = String(exported.title || 'manuscript').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') || 'manuscript';
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}.txt"`);
  return res.send(exported.version.content);
});

function manuscriptHash(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

asyncRoute('get', '/projects/:projectId/workspace', async (req, res) => {
  const snapshot = await workspaceSnapshot(requestUser(res).id, req.params.projectId);
  if (!snapshot) return res.status(404).json({ success: false, message: 'Project not found.' });
  const jobs = listUserJobs(requestUser(res).id, 12, req.params.projectId).map(jobSummary);
  return res.json({
    success: true,
    data: {
      ...snapshot,
      versions: await listManuscriptVersionSummaries(requestUser(res).id, req.params.projectId),
      jobs,
      recovery: { available: jobs.some((job) => job.status === 'complete' && job.resultAvailable) },
    },
  });
});

asyncRoute('post', '/projects/:projectId/artefacts', async (req, res) => {
  const user = requestUser(res);
  const expected = Number(String(req.headers['if-match'] || req.body?.revision || '').replace(/"/g, ''));
  if (!Number.isInteger(expected) || expected < 1) {
    return res.status(428).json({ success: false, message: 'If-Match project revision is required', code: 'REVISION_REQUIRED' });
  }
  const current = await getProject(user.id, req.params.projectId);
  if (!current) return res.status(404).json({ success: false, message: 'Project not found.' });
  const merged = mergeWorkspaceArtefacts(current.state, req.body?.artefacts && typeof req.body.artefacts === 'object' ? req.body.artefacts : {});
  const project = await updateProject(user.id, req.params.projectId, expected, merged, req.body?.title, req.body?.mode);
  if (!project) return res.status(409).json({ success: false, message: 'Project changed in another session', code: 'REVISION_CONFLICT' });
  res.setHeader('ETag', `"${project.revision}"`);
  return res.json({ success: true, data: { project, manuscriptUnchanged: true } });
});

asyncRoute('post', '/projects/:projectId/ingest', async (req, res) => {
  const user = requestUser(res);
  const current = await getProject(user.id, req.params.projectId);
  if (!current) return res.status(404).json({ success: false, message: 'Project not found.' });
  const expected = Number(String(req.headers['if-match'] || req.body?.revision || current.revision).replace(/"/g, ''));
  const text = String(req.body?.text || '').slice(0, 4_000_000);
  const title = String(req.body?.title || req.body?.filename || 'Ingested source').slice(0, 240);
  if (!text.trim()) return res.status(400).json({ success: false, message: 'Extracted text is required. Images must be OCR’d before attach.' });
  if (/^\[Image:/.test(text) && text.includes('data:image')) {
    return res.status(400).json({ success: false, message: 'Truncated image data URLs are not stored. Extract the text first.' });
  }
  const source = {
    id: `ingest-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: ['text', 'file', 'image'].includes(req.body?.kind) ? req.body.kind : 'text',
    title,
    text,
    filename: req.body?.filename ? String(req.body.filename).slice(0, 240) : undefined,
    mimeType: req.body?.mimeType ? String(req.body.mimeType).slice(0, 120) : undefined,
    extracted: req.body?.extracted !== false,
    createdAt: new Date().toISOString(),
  };
  const merged = mergeWorkspaceArtefacts(current.state, { ingest: { sources: [source] } });
  const project = await updateProject(user.id, req.params.projectId, expected, merged);
  if (!project) return res.status(409).json({ success: false, message: 'Project changed in another session', code: 'REVISION_CONFLICT' });
  return res.status(201).json({ success: true, data: { source, project, manuscriptUnchanged: true } });
});

asyncRoute('get', '/projects/:projectId/rebuild', async (req, res) => {
  return res.json({ success: true, data: await latestRebuildPlan(requestUser(res).id, req.params.projectId) });
});

asyncRoute('post', '/projects/:projectId/rebuild/analyze', async (req, res) => {
  const user = requestUser(res);
  const project = await getOwnedProject(user.id, req.params.projectId);
  if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
  const latest = await latestManuscriptVersion(user.id, project.id);
  const manuscript = latest?.content || manuscriptFromLegacyState(project.state);
  if (!manuscript.trim()) return res.status(400).json({ success: false, message: 'A manuscript is required before rebuild analysis.' });
  const chapters = splitRebuildChapters(manuscript, { projectTitle: project.title });
  const prompt = `Analyse this manuscript for structural reconstruction. Return ONLY JSON:
{"summary":"...","findings":[{"category":"structure|pacing|character|continuity","severity":"critical|major|minor","evidence":"...","recommendation":"...","chapterTitle":"..."}]}
Do not rewrite prose. Do not invent chapters. Prefer 3-8 findings.

TITLE: ${project.title}
CHAPTERS: ${chapters.map((chapter) => chapter.title).join(' | ')}
MANUSCRIPT:
${manuscript.slice(0, 70_000)}`;
  let analysis: any;
  try { analysis = parseJson(await callServerAi(prompt, true, { maxTokens: 2500, timeoutMs: 180_000 })); }
  catch { return res.status(502).json({ success: false, message: 'Rebuild analysis could not complete. The manuscript is unchanged.' }); }
  const saved = await saveRebuildPlan(user.id, project.id, {
    sourceVersionId: latest?.id || null,
    status: 'analyzed',
    analysis: { summary: String(analysis.summary || 'Analysis complete.'), findings: Array.isArray(analysis.findings) ? analysis.findings.slice(0, 12) : [] },
    changes: [],
  });
  return res.status(201).json({ success: true, data: saved });
});

asyncRoute('post', '/projects/:projectId/rebuild/plan', async (req, res) => {
  const user = requestUser(res);
  const project = await getOwnedProject(user.id, req.params.projectId);
  if (!project) return res.status(404).json({ success: false, message: 'Project not found.' });
  const latest = await latestManuscriptVersion(user.id, project.id);
  const manuscript = String(latest?.content || '');
  if (!manuscript.trim()) return res.status(400).json({ success: false, message: 'A saved version is required before a rebuild plan.' });
  const current = await latestRebuildPlan(user.id, project.id);
  const chapters = splitManuscript(manuscript, { projectTitle: project.title }).chapters;
  const chapter = selectRebuildChapter(chapters, {
    chapterIndex: parseChapterIndex(req.body?.chapterIndex),
    chapterTitle: req.body?.chapterTitle ? String(req.body.chapterTitle) : undefined,
  });
  if (!chapter) return res.status(400).json({ success: false, message: 'Choose a rebuildable chapter.' });
  const gold = req.body?.operation === 'gold';
  if (!chapter.body || chapter.body.length > 16_000) {
    return res.status(422).json({ success: false, message: 'Choose a chapter with text under 16,000 characters. Split longer chapters before revising so CASPA can read the full chapter.' });
  }
  const editorialSignals = gold ? scanProse(chapter.body).slice(0, 12).map(({ excerpt, explanation }) => ({ excerpt, explanation })) : [];
  const prompt = `${gold ? 'Gold Pass: polish ONE full chapter for voice, rhythm, clarity and unnecessary repetition.' : 'Propose a bounded reconstruction of ONE full chapter.'}
${engineRulesForMode(project.mode as NovelWriteProMode)}
Return ONLY JSON: {"rationale":"what changed and why","proposed":"full replacement chapter body"}
Keep deliberate repetitions where they serve the text. Preserve all material names, facts, claims, existing citations and unresolved tensions.
Return the whole chapter body without a heading. Do not summarise, include commentary in the prose, or rewrite other chapters.

${gold ? `EDITORIAL SIGNALS (review in context): ${JSON.stringify(editorialSignals)}` : ''}
CONTEXT:
${manuscript.slice(0, 12_000)}

CHAPTER TO REVISE:
# ${chapter.title}

${chapter.body}`;
  let planned: any;
  try {
    planned = parseJson(await callServerAi(prompt, true, { maxTokens: 8000, timeoutMs: 180_000, authorialVoice: 'none' }));
  } catch {
    return res.status(502).json({ success: false, message: 'The provider could not produce a chapter proposal. The manuscript is unchanged.' });
  }
  const proposed = typeof planned?.proposed === 'string' ? planned.proposed.trim() : '';
  if (!proposed || hasChapterHeading(proposed) || proposed === chapter.body) {
    return res.status(502).json({ success: false, message: 'The provider did not return a changed chapter body. The manuscript is unchanged.' });
  }
  const change = {
    id: `chg-${Date.now().toString(36)}`,
    chapterTitle: chapter.title,
    chapterIndex: chapter.index,
    currentExcerpt: chapter.body.slice(0, 1200),
    proposed,
    rationale: String(planned.rationale || ''),
    status: 'pending',
    ...(gold ? { operation: 'gold', editorialSignals } : {}),
  };
  const saved = await saveRebuildPlan(user.id, project.id, {
    sourceVersionId: latest?.id || null,
    status: 'planned',
    analysis: !gold && current?.sourceVersionId === latest?.id ? current.analysis : { summary: '', findings: [] },
    changes: [change],
  });
  return res.status(201).json({ success: true, data: saved });
});

asyncRoute('post', '/rebuild-plans/:planId/changes/:changeId/reject', async (req, res) => {
  const plan = await rejectRebuildChange(requestUser(res).id, req.params.planId, req.params.changeId);
  return plan ? res.json({ success: true, data: plan }) : res.status(409).json({ success: false, message: 'Change is no longer pending.' });
});

asyncRoute('post', '/rebuild-plans/:planId/changes/:changeId/accept', async (req, res) => {
  if (req.body?.authorConfirmed !== true) return res.status(400).json({ success: false, message: 'Explicit author confirmation is required.' });
  try {
    const result = await acceptRebuildChange(requestUser(res).id, req.params.planId, req.params.changeId);
    if (!result) return res.status(409).json({ success: false, message: 'Change is no longer pending.' });
    return res.status(201).json({ success: true, data: result });
  } catch (error) {
    if (isHybridConflictError(error)) {
      return res.status(409).json({ success: false, message: error.message, code: error.code });
    }
    throw error;
  }
});

const handleWorkspaceError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (isHybridConflictError(error)) {
    res.status(409).json({ success: false, message: error.message, code: error.code });
    return;
  }
  console.error('[CASPA workspace]', error instanceof Error ? error.name : 'Request failed');
  res.status(500).json({ success: false, message: 'The workspace request failed. Reload the project before retrying.' });
};
router.use(handleWorkspaceError);

export default router;
