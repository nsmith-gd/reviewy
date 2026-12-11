// `debrief`: a small web page on this computer. Paste a YouTube or Google Drive link, get a Discord-ready review.
// The server listens on 127.0.0.1 only and checks Host and Origin, so other machines and other websites can't use it.
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { loadConfig, saveConfig } from './config.mjs';
import { checks } from './doctor.mjs';
import { DEFAULT_ALLOWED_HOSTS, detectSource } from './pipeline/fetch.mjs';
import { cacheRoot, jobDir, loadCachedJob, reviewOne } from './pipeline/review.mjs';
import { reviewMarkdown } from './render/markdown.mjs';
import { keyFrames, pasteMessages } from './render/paste.mjs';
import { cleanProject, cleanSite, createTicket, jiraReady, syncAssignee, testJira } from './jira.mjs';
import { findMember, normalizeTeam } from './team.mjs';
import { IS_WIN, newId, run } from './util.mjs';
import { VERSION } from './version.mjs';

const UI = new URL('./ui.html', import.meta.url);

/** The source for a pasted link, or an error message. */
export function parseLink(url, cfg = loadConfig()) {
  const source = detectSource(url, { allowedHosts: [...DEFAULT_ALLOWED_HOSTS, ...(cfg.allowedHosts || [])] });
  if (!source) return { error: 'Paste a YouTube or Google Drive link to a video.' };
  return { source };
}

export function projectFrom(cfg) {
  return { name: cfg.projectName, glossary: cfg.glossary, departments: cfg.departments, guidance: cfg.guidance, language: cfg.language, team: normalizeTeam(cfg.team) };
}

/** Everything the page needs to show a finished review. */
export function resultFor(id, cfg = loadConfig()) {
  const job = loadCachedJob(cfg, id);
  if (!job) return null;
  const dir = jobDir(cfg, id);
  const read = (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : '');
  const team = normalizeTeam(cfg.team);
  return {
    title: job.meta.title,
    url: job.meta.source?.url,
    messages: pasteMessages(job.review, job.meta, { limit: cfg.messageLimit, team }),
    feedback: job.review.feedback.map((f, index) => ({ index, t: f.t, priority: f.priority, area: f.area, title: f.title, assignee: f.assignee || '', jira: f.jira || null, jiraError: f.jiraError || '' })),
    jira: jiraReady(cfg),
    team: team.map((m) => ({ discord: m.discord, id: m.id || '' })),
    frames: keyFrames(job.review, job.frames),
    markdown: read('review.md'),
    transcript: read('transcript.txt'),
    transcriptIssue: job.meta.transcriptIssue || null,
    noWhisper: Boolean(job.meta.noWhisper),
  };
}

// Changes to one review happen one at a time, so a reassignment can't overwrite tickets being written.
const locks = new Map();
function serial(id, fn) {
  const run = (locks.get(id) || Promise.resolve()).then(fn, fn);
  locks.set(id, run.catch(() => {}));
  return run;
}

function saveReview(job, cfg) {
  writeFileSync(join(job.dir, 'review.json'), JSON.stringify(job.review, null, 2));
  writeFileSync(join(job.dir, 'review.md'), reviewMarkdown(job.review, job.meta, { team: normalizeTeam(cfg.team) }));
}

/**
 * Hand one feedback item to someone else (or nobody), rewrite the saved review, and move its Jira ticket too.
 * Returns {result, warning?} or {error}.
 */
export function assignItem(id, index, assignee, cfg = loadConfig()) {
  return serial(id, async () => {
    const job = loadCachedJob(cfg, id);
    if (!job) return { error: 'Review not found.' };
    const item = job.review.feedback[index];
    if (!Number.isInteger(index) || !item) return { error: 'No such feedback item.' };
    const team = normalizeTeam(cfg.team);
    const m = assignee ? findMember(team, assignee) : null;
    if (assignee && !m) return { error: `${assignee} isn't on the team. Add them under Team.` };
    item.assignee = m ? m.discord : '';
    saveReview(job, cfg);
    const warning = item.jira?.key && jiraReady(cfg) ? await syncAssignee(cfg, item.jira.key, m) : '';
    return { result: resultFor(id, cfg), ...(warning ? { warning } : {}) };
  });
}

/** Make Jira Tasks for these feedback items (skipping any that already have one). */
export function createTickets(id, indexes, cfg = loadConfig()) {
  return serial(id, async () => {
    if (!jiraReady(cfg)) return { error: 'Set up Jira first: Settings → Jira.' };
    const job = loadCachedJob(cfg, id);
    if (!job) return { error: 'Review not found.' };
    const team = normalizeTeam(cfg.team);
    const created = [];
    const problems = [];
    for (const index of indexes) {
      const item = job.review.feedback[index];
      if (!Number.isInteger(index) || !item || item.jira?.key) continue;
      try {
        item.jira = await createTicket(cfg, item, job.meta, { team, framesDir: job.framesDir });
        delete item.jiraError;
        created.push(item.jira.key);
        if (item.jira.warning) problems.push(`${item.jira.key}: ${item.jira.warning}`);
      } catch (err) {
        item.jiraError = err.message;
        problems.push(err.message);
      }
      saveReview(job, cfg);
    }
    return { result: resultFor(id, cfg), created, problems: [...new Set(problems)] };
  });
}

/** After a review: tickets for every 🔴 item, when Jira is set up and that's switched on. */
export async function autoTickets(id, cfg = loadConfig()) {
  if (!jiraReady(cfg) || cfg.jiraAutoHigh === false) return null;
  const job = loadCachedJob(cfg, id);
  const high = (job?.review.feedback || []).flatMap((f, i) => (f.priority === 'high' ? [i] : []));
  return high.length ? createTickets(id, high, cfg) : null;
}

/** Finished reviews in the cache, newest first. */
export function recentReviews(cfg = loadConfig(), limit = 30) {
  const root = cacheRoot(cfg);
  if (!existsSync(root)) return [];
  const out = [];
  for (const id of readdirSync(root)) {
    const meta = join(root, id, 'meta.json');
    if (!existsSync(join(root, id, 'review.json')) || !existsSync(meta)) continue;
    try {
      const m = JSON.parse(readFileSync(meta, 'utf8'));
      out.push({ id, title: m.title || 'Video', url: m.source?.url, when: statSync(meta).mtimeMs, status: 'done' });
    } catch {}
  }
  return out.sort((a, b) => b.when - a.when).slice(0, limit);
}

/** Delete cached reviews older than cacheRetentionDays, and any unfinished leftovers older than a day. */
export function sweepCache(cfg = loadConfig()) {
  const root = cacheRoot(cfg);
  if (!existsSync(root)) return;
  const now = Date.now();
  for (const id of readdirSync(root)) {
    const dir = join(root, id);
    try {
      const age = (now - statSync(dir).mtimeMs) / 86400_000;
      const done = existsSync(join(dir, 'review.json'));
      if ((done && age > (cfg.cacheRetentionDays || 14)) || (!done && age > 1)) rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

/** Runs reviews one at a time and tells listeners as each one moves along. */
export class Reviews {
  constructor({ cfg = () => loadConfig() } = {}) {
    this.cfg = cfg;
    this.jobs = new Map();
    this.queue = [];
    this.running = null;
  }

  start(url, context = '') {
    const cfg = this.cfg();
    const { source, error } = parseLink(url, cfg);
    if (error) return { error };
    const job = { id: `${new Date().toISOString().slice(0, 10)}-${newId(4)}`, url: source.url, source, context: String(context || '').slice(0, 2000), status: 'queued', stage: 'queued', pct: null, text: '', title: '', error: '', listeners: new Set(), ac: new AbortController(), started: Date.now() };
    this.jobs.set(job.id, job);
    this.queue.push(job);
    this.next();
    return { id: job.id };
  }

  snapshot(id) {
    const j = this.jobs.get(id);
    if (!j) {
      const result = resultFor(id, this.cfg());
      return result ? { id, status: 'done', title: result.title, url: result.url, result } : null;
    }
    const s = { id, status: j.status, stage: j.stage, pct: j.pct, text: j.text, title: j.title, url: j.url, error: j.error, position: this.queue.indexOf(j) };
    if (j.status === 'done') s.result = resultFor(id, this.cfg());
    return s;
  }

  list() {
    const live = [...this.jobs.values()].filter((j) => j.status !== 'done').map((j) => ({ id: j.id, title: j.title || j.url, url: j.url, when: j.started, status: j.status }));
    return [...live.reverse(), ...recentReviews(this.cfg())];
  }

  subscribe(id, fn) {
    const j = this.jobs.get(id);
    if (!j) return () => {};
    j.listeners.add(fn);
    return () => j.listeners.delete(fn);
  }

  cancel(id) {
    const j = this.jobs.get(id);
    if (!j || ['done', 'failed', 'cancelled'].includes(j.status)) return false;
    const q = this.queue.indexOf(j);
    if (q >= 0) this.queue.splice(q, 1);
    j.ac.abort();
    if (j.status === 'queued') this.update(j, { status: 'cancelled', stage: 'cancelled' });
    return true;
  }

  update(j, patch) {
    Object.assign(j, patch);
    const s = this.snapshot(j.id);
    for (const fn of j.listeners) fn(s);
  }

  async next() {
    if (this.running || !this.queue.length) return;
    const j = this.queue.shift();
    this.running = j;
    for (const other of this.queue) this.update(other, {});
    const cfg = this.cfg();
    try {
      this.update(j, { status: 'running', stage: 'downloading', pct: 0 });
      await reviewOne(
        { id: j.id, source: j.source, context: j.context, project: projectFrom(cfg), frames: true },
        {
          cfg,
          signal: j.ac.signal,
          progress: (stage, p = {}) => this.update(j, { stage, pct: p.pct ?? null, text: p.text || '', ...(p.title ? { title: p.title } : {}) }),
        },
      );
      if (jiraReady(cfg) && cfg.jiraAutoHigh !== false) {
        this.update(j, { stage: 'reviewing', pct: null, text: 'Creating Jira tickets for 🔴 items' });
        await autoTickets(j.id, cfg).catch(() => {}); // problems are saved on each item and shown on the page
      }
      this.update(j, { status: 'done', stage: 'done' });
    } catch (err) {
      if (j.ac.signal.aborted) this.update(j, { status: 'cancelled', stage: 'cancelled' });
      else this.update(j, { status: 'failed', stage: 'failed', error: err.message });
      rmSync(jobDir(cfg, j.id), { recursive: true, force: true });
    } finally {
      this.running = null;
      this.next();
    }
  }
}

// ---- HTTP ------------------------------------------------------------------------------------------------

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

async function readBody(req) {
  let s = '';
  for await (const c of req) {
    s += c;
    if (s.length > 100_000) throw new Error('too large');
  }
  return s ? JSON.parse(s) : {};
}

const SETTINGS = ['glossary', 'projectName', 'model', 'messageLimit', 'team', 'jiraSite', 'jiraProject', 'jiraEmail', 'jiraAutoHigh'];
// The API token is never sent back to the page; it only learns whether one is saved.
const shownSettings = (cfg) => ({ ...Object.fromEntries(SETTINGS.map((k) => [k, cfg[k]])), jiraTokenSet: Boolean(cfg.jiraToken) });

export function createApp({ reviews = new Reviews(), port: getPort = () => server.address().port } = {}) {
  let checkCache = null;
  const server = createServer(async (req, res) => {
    const port = getPort();
    // Only this computer, through the address we gave it: blocks DNS-rebinding and other sites' scripts.
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host)) return send(res, 403, { error: 'Forbidden' });
    if (req.method !== 'GET' && req.headers.origin && ![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(req.headers.origin)) return send(res, 403, { error: 'Forbidden' });
    if (req.method === 'POST' && !String(req.headers['content-type']).startsWith('application/json')) return send(res, 415, { error: 'JSON only' });
    const url = new URL(req.url, 'http://x');
    const parts = url.pathname.split('/').filter(Boolean);
    try {
      if (req.method === 'GET' && url.pathname === '/') return send(res, 200, readFileSync(UI, 'utf8'), 'text/html; charset=utf-8');
      if (parts[0] !== 'api') return send(res, 404, { error: 'Not found' });
      const route = `${req.method} /${parts.slice(1, 2).join('/')}`;

      if (route === 'GET /hello') return send(res, 200, { app: 'debrief', version: VERSION });
      if (route === 'GET /checks') {
        if (!checkCache || url.searchParams.has('fresh')) checkCache = checks();
        return send(res, 200, await checkCache);
      }
      if (route === 'GET /settings') {
        return send(res, 200, shownSettings(reviews.cfg()));
      }
      if (route === 'POST /settings') {
        const b = await readBody(req);
        const patch = {};
        if (Array.isArray(b.glossary)) patch.glossary = b.glossary.map((x) => String(x).trim()).filter(Boolean).slice(0, 200);
        if (typeof b.projectName === 'string') patch.projectName = b.projectName.trim().slice(0, 100);
        if (['sonnet', 'opus', 'haiku'].includes(b.model)) patch.model = b.model;
        if ([2000, 4000].includes(b.messageLimit)) patch.messageLimit = b.messageLimit;
        if (Array.isArray(b.team)) patch.team = normalizeTeam(b.team);
        if (typeof b.jiraSite === 'string') {
          patch.jiraSite = cleanSite(b.jiraSite);
          if (b.jiraSite.trim() && !patch.jiraSite) return send(res, 400, { error: 'The Jira site should look like yourteam.atlassian.net.' });
        }
        if (typeof b.jiraProject === 'string') {
          patch.jiraProject = cleanProject(b.jiraProject);
          if (b.jiraProject.trim() && !patch.jiraProject) return send(res, 400, { error: 'The Jira project should be a key like ZQ, or a link to the project.' });
        }
        if (typeof b.jiraEmail === 'string') patch.jiraEmail = b.jiraEmail.trim().slice(0, 200);
        if (typeof b.jiraToken === 'string' && b.jiraToken.trim()) patch.jiraToken = b.jiraToken.trim().slice(0, 500);
        if (b.jiraToken === null) patch.jiraToken = '';
        if (typeof b.jiraAutoHigh === 'boolean') patch.jiraAutoHigh = b.jiraAutoHigh;
        return send(res, 200, shownSettings(saveConfig(patch)));
      }
      if (route === 'GET /jira') {
        return send(res, 200, await testJira(reviews.cfg()));
      }
      if (route === 'GET /reviews' && parts.length === 2) return send(res, 200, reviews.list());
      if (route === 'POST /reviews' && parts.length === 2) {
        const b = await readBody(req);
        const r = reviews.start(b.url, b.context);
        return send(res, r.error ? 400 : 200, r);
      }
      if (parts[1] === 'reviews' && parts[2]) {
        const id = parts[2];
        if (!/^[\w-]+$/.test(id)) return send(res, 400, { error: 'Bad id' });
        if (req.method === 'GET' && parts.length === 3) {
          const s = reviews.snapshot(id);
          return s ? send(res, 200, s) : send(res, 404, { error: 'Not found' });
        }
        if (req.method === 'POST' && parts[3] === 'cancel') return send(res, 200, { ok: reviews.cancel(id) });
        if (req.method === 'POST' && parts[3] === 'assign') {
          const b = await readBody(req);
          const r = await assignItem(id, b.index, typeof b.assignee === 'string' ? b.assignee : '', reviews.cfg());
          return send(res, r.error ? 400 : 200, r.error ? r : { ...r.result, warning: r.warning || '' });
        }
        if (req.method === 'POST' && parts[3] === 'jira') {
          const b = await readBody(req);
          const indexes = Array.isArray(b.indexes) ? b.indexes.filter(Number.isInteger).slice(0, 200) : [];
          const r = await createTickets(id, indexes, reviews.cfg());
          return send(res, r.error ? 400 : 200, r.error ? r : { ...r.result, created: r.created, problems: r.problems });
        }
        if (req.method === 'GET' && parts[3] === 'events') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
          const emit = (s) => res.write(`data: ${JSON.stringify(s)}\n\n`);
          emit(reviews.snapshot(id) || { id, status: 'missing' });
          const off = reviews.subscribe(id, emit);
          const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
          req.on('close', () => {
            off();
            clearInterval(ping);
          });
          return;
        }
        if (req.method === 'GET' && parts[3] === 'frames' && /^f\d{3}\.jpg$/.test(parts[4] || '')) {
          const file = join(jobDir(reviews.cfg(), id), 'frames', parts[4]);
          if (!existsSync(file)) return send(res, 404, { error: 'Not found' });
          res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'max-age=86400' });
          return res.end(readFileSync(file));
        }
      }
      return send(res, 404, { error: 'Not found' });
    } catch (err) {
      return send(res, 500, { error: err.message });
    }
  });
  return server;
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

function isDebriefAt(port) {
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/api/hello', timeout: 2000, headers: { host: `127.0.0.1:${port}` } }, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(s).app === 'debrief');
        } catch {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => req.destroy());
    req.end();
  });
}

export async function openBrowser(url) {
  try {
    if (IS_WIN) await run('rundll32', ['url.dll,FileProtocolHandler', url], { allowFail: true, timeoutMs: 10_000 });
    else if (process.platform === 'darwin') await run('open', [url], { allowFail: true, timeoutMs: 10_000 });
    else await run('xdg-open', [url], { allowFail: true, timeoutMs: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export async function startApp({ open = true, port } = {}) {
  const cfg = loadConfig();
  sweepCache(cfg);
  const wanted = Number(port || cfg.port) || 4747;
  let actual;
  const server = createApp({ port: () => actual });
  try {
    actual = await listen(server, wanted);
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    if (await isDebriefAt(wanted)) {
      const url = `http://127.0.0.1:${wanted}/`;
      console.log(`Debrief is already open at ${url}`);
      if (open) await openBrowser(url);
      return null;
    }
    actual = await listen(server, 0);
  }
  const url = `http://127.0.0.1:${actual}/`;
  console.log(`Debrief is running at ${url}`);
  console.log('Keep this window open while you use it. Press Ctrl+C to quit.');
  if (open && !(await openBrowser(url))) console.log('Open that address in your browser.');
  const stop = () => {
    console.log('\nBye.');
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return { server, port: actual, url };
}
