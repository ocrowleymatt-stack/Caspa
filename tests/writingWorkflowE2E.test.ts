import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer, { type Page } from 'puppeteer';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function button(page: Page, label: string, scope = 'body') {
  await page.waitForFunction((label, scope) => Array.from(document.querySelectorAll<HTMLButtonElement>(`${scope} button`))
    .some((item) => item.textContent?.trim() === label && !item.disabled), {}, label, scope);
  await page.evaluate((label, scope) => Array.from(document.querySelectorAll<HTMLButtonElement>(`${scope} button`))
    .find((item) => item.textContent?.trim() === label && !item.disabled)?.click(), label, scope);
}

async function status(page: Page, message: string) {
  await page.waitForFunction((message) => document.querySelector('.desk-banner')?.textContent?.includes(message), {}, message);
}

const database = process.env.CASPA_E2E_DATABASE_URL;
test('writing desk: full book, chapter preview, import, reconstruction, continuation and Gold Pass through the built app',
  { skip: !database, timeout: 90_000 }, async () => {
    const prompts: string[] = [];
    const stockLine = 'For what felt like an eternity, the keeper watched the gap.';
    const revisedLine = 'The keeper kept his finger on the minute hand until the light returned.';
    const bookFindings = [{ quote: stockLine, problem: 'The generic time phrase dulls the wait.', direction: 'Give the wait a physical measure.' }];
    const directions = ['north', 'south', 'east', 'west', 'seaward', 'landward', 'upstream', 'downstream', 'port', 'starboard'];
    const landmarks = ['pier', 'shed', 'jetty', 'boathouse', 'stair', 'rope', 'wall', 'rail', 'dock', 'slipway'];
    const draftSection = (section: number) => Array.from({ length: 247 }, (_, index) =>
      `Buoy ${index + 1} passed ${directions[index % 10]} as the keeper lifted watch ${section} lamp towards the ${landmarks[Math.floor(index / 10) % 10]}.`).join(' ');
    let releaseLastSection: () => void;
    const lastSectionReady = new Promise<void>((resolve) => { releaseLastSection = resolve; });
    const provider = createServer(async (req, res) => {
      let body = '';
      for await (const part of req) body += part;
      const prompt = String(JSON.parse(body).messages.at(-1).content);
      prompts.push(prompt);
      if (prompt.startsWith('CASPA ')) {
        let answer: object = {};
        if (prompt.startsWith('CASPA SECTION EDITOR')) {
          const heldBook = prompt.includes('BOOK BRIEF: A second keeper');
          answer = {
            summary: 'The keeper signals to the boat and measures the approach.',
            findings: heldBook
              ? [{ quote: 'Made-up quotation', problem: 'A fabricated finding.', direction: 'Never apply this.' }]
              : prompt.includes(stockLine) ? bookFindings : [],
          };
        } else if (prompt.startsWith('CASPA WHOLE-BOOK EDITOR')) {
          answer = { findings: [] };
        } else if (prompt.startsWith('CASPA EDIT PRESERVATION REVIEW')) {
          answer = { accepted: true, losses: [] };
        } else if (prompt.startsWith('CASPA PASSAGE EDITOR')) {
          answer = { patches: [{ before: stockLine, after: revisedLine }] };
        }
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
      }
      const wholeBookChapter = prompt.includes('BOOK: The Last Watch') && prompt.match(/^CHAPTER (\d+):/m);
      const section = Number(wholeBookChapter?.[1]);
      if (section === 25) await lastSectionReady;
      const value = prompt.includes('Plan the complete book from the author’s brief.')
        ? prompt.includes('BOOK PURPOSE: A second keeper')
          ? JSON.stringify({ chapters: [{ title: 'A Watch', summary: 'The keeper signals to the boat.' }] })
          : JSON.stringify({ chapters: Array.from({ length: 25 }, (_, index) => {
          if (index === 0) return { title: 'Last Signal', summary: 'The light fails and the keeper commits to signalling by hand.' };
          if (index === 24) return { title: 'Safe Harbour', summary: 'The boat reaches harbour and the keeper learns who was aboard.' };
          return { title: `Watch ${index + 1}`, summary: `The keeper tries a new signal during watch ${index + 1}.` };
        }) })
        : wholeBookChapter
          ? (section === 25
            ? `${draftSection(section)} The boat drew alongside and the keeper recognised his brother at the bow.`
            : section === 1 ? `${stockLine} ${draftSection(section)}` : draftSection(section))
          : prompt.includes('BOOK: Held Book') && prompt.includes('CHAPTER 1:') ? draftSection(1).split(' ').slice(0, 510).join(' ')
          : prompt.includes('Review the candidate')
        ? JSON.stringify({ approved: true, violations: [], summary: 'Tide chronology holds.' })
        : prompt.includes('Operation: opening')
          ? 'The clerk marked the tide an hour early.'
          : prompt.includes('Operation: append')
            ? 'At dawn the harbourmaster found the ledger open.'
            : prompt.includes('bounded reconstruction')
              ? JSON.stringify({ proposed: 'The watchman hid the receipt beneath the clock.', rationale: 'Moved the action forward.' })
              : prompt.includes('Gold Pass: polish')
                ? JSON.stringify({ proposed: 'The watchman slid the receipt beneath the clock.', rationale: 'Sharpened the verb.' })
                : null;
      res.writeHead(value ? 200 : 400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: value } }] }));
    });
    const providerPort = await listen(provider);
    const slot = createServer();
    const port = await listen(slot);
    await new Promise<void>((resolve) => slot.close(() => resolve()));
    const directory = await mkdtemp(join(tmpdir(), 'caspa-workflow-'));
    const base = `http://127.0.0.1:${port}`;
    const auth = { 'x-caspa-proxy-secret': 'writing-workflow-test', 'x-authentik-uid': `fixture-${process.pid}-${Date.now()}` };
    const app = spawn(process.execPath, ['dist/server.cjs'], { env: {
      PATH: process.env.PATH, NODE_ENV: 'production', PORT: String(port),
      CASPA_DATABASE_URL: database, CASPA_DATA_DIR: directory,
      CASPA_PROXY_SHARED_SECRET: auth['x-caspa-proxy-secret'], UNIFIED_ROUTER_URL: `http://127.0.0.1:${providerPort}`,
    } });
    let logs = '';
    app.stdout.on('data', (chunk) => { logs += chunk; });
    app.stderr.on('data', (chunk) => { logs += chunk; });
    let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
    const get = async (route: string) => {
      const result = await fetch(base + route, { headers: auth });
      assert.ok(result.ok, `${route} returned ${result.status}`);
      return (await result.json()).data;
    };
    try {
      let healthy = false;
      for (let attempt = 0; attempt < 100 && app.exitCode === null; attempt++) {
        if (await fetch(base + '/health').then((res) => res.ok).catch(() => false)) { healthy = true; break; }
        await delay(100);
      }
      assert.ok(healthy, logs);
      assert.equal((await fetch(base + '/api/projects')).status, 401);
      browser = await puppeteer.launch({ headless: true, pipe: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
      const page = await browser.newPage();
      page.setDefaultTimeout(12_000);
      await page.setViewport({ width: 1440, height: 1000 });
      await page.setRequestInterception(true);
      page.on('request', (req) => {
        if (req.url().startsWith(base + '/')) void req.continue({ headers: { ...req.headers(), ...auth } });
        else void req.abort();
      });
      await page.goto(base, { waitUntil: 'domcontentloaded' });
      const newBook = async (title: string, idea: string) => {
        await page.waitForSelector('input[aria-label="New project title"]');
        await page.type('input[aria-label="New project title"]', title);
        await page.type('textarea[aria-label="Rough project idea"]', idea);
        await button(page, 'Create project');
        await status(page, 'Project ready.');
        const { projects } = await get('/api/projects');
        return projects.find((project: { title: string }) => project.title === title).id as string;
      };
      const latest = (id: string) => get(`/api/v2/projects/${id}/versions/latest`);
      const preview = async (title: string) => {
        await page.type('input[aria-label="Chapter title"]', title);
        await button(page, 'Write a private preview');
        await status(page, 'Preview ready.');
      };

      await page.waitForSelector('input[aria-label="New project title"]');
      assert.equal(await page.$('nav[aria-label="Project workflow"]'), null);
      await page.setViewport({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
      await page.setViewport({ width: 1440, height: 1000 });
      await page.type('input[aria-label="New project title"]', 'The Last Watch');
      await page.type('textarea[aria-label="Rough project idea"]', 'A lighthouse keeper must guide the last boat through the fog.');
      await page.type('input[aria-label="Target words"]', '80000');
      await page.click('.desk-writing-brief summary');
      await page.type('input[placeholder="e.g. Dry, observant, sparing with adjectives"]', 'Dry and intimate.');
      await page.type('textarea[placeholder="Point of view, things to keep, or things to avoid"]', 'Keep the keeper’s point of view.');
      await button(page, 'Build full book', '[data-testid="new-project-form"]');
      await status(page, 'CASPA is building your book.');
      const books = (await get('/api/projects')).projects;
      const wholeBookId = books.find((project: { title: string }) => project.title === 'The Last Watch').id;
      const wholeBookPath = `/api/v2/projects/${wholeBookId}/full-book`;
      const bookJob = await get(wholeBookPath);
      assert.ok(bookJob.id);
      const repeated = await fetch(base + wholeBookPath, { method: 'POST', headers: auth });
      assert.equal((await repeated.json()).data.id, bookJob.id);
      assert.equal((await fetch(base + wholeBookPath, { headers: { ...auth, 'x-authentik-uid': 'another-reader' } })).status, 404);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.hybrid-project-card');
      await page.evaluate(() => Array.from(document.querySelectorAll<HTMLButtonElement>('.hybrid-project-card'))
        .find((item) => item.querySelector('h3')?.textContent === 'The Last Watch')?.click());
      await page.waitForSelector('[aria-label="Full book progress"]');
      assert.equal((await fetch(base + `/api/jobs/${bookJob.id}/result`, { headers: auth })).status, 409);
      assert.equal((await fetch(base + `/api/caspa/gold/jobs/${bookJob.id}`, { headers: auth })).status, 404);
      releaseLastSection!();
      await button(page, 'Review full manuscript');
      await page.waitForSelector('[aria-label="Full book preview"]');
      const readSection = () => page.$eval('[aria-label="Full book preview"]', (section) => section.textContent || '');
      const firstSection = await readSection();
      assert.match(firstSection, /^Last Signal/);
      const [headingColor, readerBackground] = await page.$eval('.desk-book-reader h3', (heading) => [
        getComputedStyle(heading).color, getComputedStyle(heading.parentElement!).backgroundColor,
      ]);
      const luminance = (color: string) => {
        const channels = (color.match(/[\d.]+/g) || []).slice(0, 3).map((value) => {
          const channel = Number(value) / 255;
          return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
      };
      const foreground = luminance(headingColor);
      const background = luminance(readerBackground);
      const readerContrast = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      assert.ok(readerContrast >= 4.5, `Reader heading contrast is ${readerContrast.toFixed(2)}:1`);
      assert.ok(firstSection.includes(revisedLine));
      assert.ok(!firstSection.includes(stockLine));
      await page.setViewport({ width: 390, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
      await page.select('.desk-reader-controls select', '24');
      await page.waitForFunction(() => document.querySelector('.desk-book-reader h3')?.textContent === 'Safe Harbour');
      assert.match(await readSection(), /recognised his brother/);
      assert.ok(prompts.some((prompt) => prompt.includes('Plan the complete book') && prompt.includes('Requested voice: Dry and intimate.')));
      const chapterPrompts = prompts.filter((prompt) => prompt.includes('BOOK: The Last Watch') && /^CHAPTER \d+:/m.test(prompt));
      assert.equal(chapterPrompts.length, 25);
      assert.ok(chapterPrompts.every((prompt) => prompt.includes('[O’CROWLEY FICTION MASTER CONTROL')
        && prompt.includes('CASPA FICTION HUMANITY CONTRACT')
        && prompt.includes('Keep the keeper’s point of view.')));
      assert.ok(prompts.some((prompt) => prompt.startsWith('CASPA PASSAGE EDITOR') && prompt.includes('Keep the keeper’s point of view.')
        && prompt.includes('ACTUAL READINGS FROM RELATED SECTIONS')));
      assert.ok(prompts.filter((prompt) => prompt.startsWith('CASPA WHOLE-BOOK EDITOR')).length >= 2);
      const reviewed = (await get(`/api/jobs/${bookJob.id}/result`)).result;
      assert.deepEqual(reviewed.editorial, { status: 'passed', sectionsReviewed: 25, passagesRevised: 1 });
      assert.equal((await get(`/api/v2/projects/${wholeBookId}/versions`)).versions.length, 0);
      await button(page, 'Keep full manuscript');
      await status(page, 'Kept as version 1.');
      const wholeVersion = await latest(wholeBookId);
      assert.equal(wholeVersion.trigger, 'full-book-accepted');
      assert.ok(wholeVersion.wordCount >= 80_000);
      assert.equal(wholeVersion.chapterCount, 25);
      assert.equal(wholeVersion.content, reviewed.finalText);
      await page.setViewport({ width: 1440, height: 1000 });

      const heldResponse = await fetch(base + '/api/projects', {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectKey: 'held-book', title: 'Held Book', mode: 'novel',
          state: { brief: { idea: 'A second keeper begins the morning watch.', targetWordCount: 500 } } }),
      });
      assert.equal(heldResponse.status, 201);
      const heldProjectId = (await heldResponse.json()).data.id;
      const heldPath = `/api/v2/projects/${heldProjectId}/full-book`;
      const response = await fetch(base + heldPath, { method: 'POST', headers: auth });
      assert.equal(response.status, 202);
      const heldJobId = (await response.json()).data.id;
      let held;
      for (let attempt = 0; attempt < 40; attempt++) {
        held = await get(heldPath);
        if (held?.status === 'failed') break;
        await delay(100);
      }
      assert.equal(held?.stage, 'editorial-hold');
      assert.equal(held?.resumable, true);
      assert.equal(held?.resultAvailable, false);
      assert.equal((await fetch(base + `/api/jobs/${heldJobId}/result`, { headers: auth })).status, 409);
      assert.equal((await get(`/api/v2/projects/${heldProjectId}/versions`)).versions.length, 0);

      await page.click('[data-testid="desk-stage-library"]');
      await button(page, 'New book');
      const created = await newBook('Tide Tables', 'A clerk keeps the tide tables and suspects they are wrong.');
      await page.click('[data-testid="desk-stage-draft"]');
      await preview('Chapter 1');
      assert.equal((await get(`/api/v2/projects/${created}/versions`)).versions.length, 0);
      await button(page, 'Keep as a version');
      await status(page, 'Kept as version 1.');
      assert.equal((await latest(created)).content, '# Chapter 1\n\nThe clerk marked the tide an hour early.');
      assert.ok(prompts.some((prompt) => prompt.includes('A clerk keeps the tide tables')));

      await page.click('[data-testid="desk-stage-library"]');
      await button(page, 'New book');
      const imported = await newBook('Harbour Ledger', 'The harbour ledger contains an unexplained receipt.');
      const original = 'Front matter  \r\n\r\nChapter 1: Watch\r\n\r\nThe watchman read the receipt.\r\n\r\nChapter 2: Dawn\r\n\r\nThe bell rang once.  \r\n'
        + 'The clerk wrote down the numbers as the bell rang. '.repeat(51);
      const file = join(directory, 'ledger.txt');
      await writeFile(file, original);
      await button(page, 'Import manuscript');
      const input = await page.waitForSelector('input[aria-label="Import manuscript file"]');
      await input!.uploadFile(file);
      await status(page, 'Saved as version 1.');
      const first = await latest(imported);
      assert.equal(first.content, original);
      const projectUrl = `/api/projects/${imported}`;
      const sources = (await get(projectUrl)).state.ingest.sources;
      assert.equal(sources[0].text, original);

      await page.click('[data-testid="desk-stage-revise"]');
      await page.select('[aria-label="Chapter to rebuild"]', '0');
      await button(page, 'Reconstruct chapter');
      await status(page, 'Reconstruction preview ready');
      assert.equal((await latest(imported)).id, first.id);
      await button(page, 'Accept as new version', '[data-testid="rebuild-panel"]');
      await status(page, 'Kept as version 2.');
      const reconstruction = await latest(imported);
      assert.equal(reconstruction.content, original.replace('The watchman read the receipt.', 'The watchman hid the receipt beneath the clock.'));
      assert.equal(reconstruction.sourceVersionId, first.id);

      await page.click('[data-testid="desk-stage-draft"]');
      await preview('Chapter 3');
      await button(page, 'Keep as a version');
      await status(page, 'Kept as version 3.');
      const continued = await latest(imported);
      assert.ok(continued.content.startsWith(reconstruction.content));
      assert.match(continued.content, /At dawn the harbourmaster found the ledger open\.$/);
      assert.ok(prompts.some((prompt) => prompt.includes('Operation: append') && prompt.includes('hid the receipt')));

      await page.click('[data-testid="desk-stage-revise"]');
      await page.select('[aria-label="Chapter to rebuild"]', '0');
      await button(page, 'Run Gold Pass');
      await status(page, 'Gold Pass preview ready');
      assert.equal((await latest(imported)).id, continued.id);
      await button(page, 'Reject change', '[data-testid="rebuild-panel"]');
      await status(page, 'The page is unchanged.');
      assert.equal((await latest(imported)).id, continued.id);
      await button(page, 'Run Gold Pass');
      await status(page, 'Gold Pass preview ready');
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('.hybrid-project-card');
      await page.evaluate(() => Array.from(document.querySelectorAll<HTMLButtonElement>('.hybrid-project-card'))
        .find((item) => item.querySelector('h3')?.textContent === 'Harbour Ledger')?.click());
      await page.click('[data-testid="desk-stage-revise"]');
      await button(page, 'Accept as new version', '[data-testid="rebuild-panel"]');
      await status(page, 'Kept as version 4.');
      const gold = await latest(imported);
      assert.equal(gold.trigger, 'gold-accepted');
      assert.equal(gold.sourceVersionId, continued.id);
      assert.equal(gold.content, continued.content.replace('hid the receipt', 'slid the receipt'));
      assert.deepEqual((await get(projectUrl)).state.ingest.sources, sources);

      const draftEndpoint = base + `/api/v2/projects/${imported}/draft-preview`;
      const post = (url: string, body: object) => fetch(url, {
        method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const newPreview = await post(draftEndpoint, { chapterTitle: 'Chapter 4', mode: 'append' });
      assert.equal(newPreview.status, 201);
      const draft = (await newPreview.json()).data;
      const acceptEndpoint = base + `/api/v2/draft-previews/${draft.id}/accept`;
      assert.equal((await post(acceptEndpoint, {})).status, 400);
      const otherEdit = await post(base + `/api/v2/projects/${imported}/versions`, {
        name: 'Another tab saved', expectedSourceVersionId: gold.id, content: gold.content,
      });
      assert.equal(otherEdit.status, 201);
      const saved = (await otherEdit.json()).data;
      assert.equal((await post(acceptEndpoint, { authorConfirmed: true })).status, 409);
      assert.equal((await latest(imported)).id, saved.id);

      const preflight = await fetch(base + `/api/v2/projects/${imported}/export-preflight`, { method: 'POST', headers: auth });
      assert.ok(preflight.ok);
      assert.equal((await preflight.json()).data.passed, true);
      const exported = await fetch(base + `/api/v2/projects/${imported}/export.txt`, { headers: auth });
      assert.ok(exported.ok);
      assert.equal(await exported.text(), gold.content);

      await page.click('[data-testid="desk-stage-library"]');
      const libraryImport = await page.waitForSelector('input[aria-label="Import manuscript from the library"]');
      await libraryImport!.uploadFile(file);
      await status(page, 'Manuscript imported and saved as version 1.');
      const { projects } = await get('/api/projects');
      const directImport = projects.find((project: { title: string }) => project.title === 'ledger');
      assert.ok(directImport?.id);
      assert.equal((await latest(directImport.id)).content, original);
      assert.equal((await get(`/api/projects/${directImport.id}`)).state.ingest.sources[0].text, original);
    } finally {
      releaseLastSection!();
      await browser?.close();
      if (app.exitCode === null) {
        const exited = once(app, 'exit');
        app.kill();
        await exited;
      }
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
      await rm(directory, { force: true, recursive: true });
    }
  });
