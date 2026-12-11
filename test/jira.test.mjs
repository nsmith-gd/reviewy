// Jira tickets end to end against a stand-in Jira Cloud server: 🔴 items get Tasks as the review finishes, others on
// click, assignees follow the team list, reassigning moves the ticket, and nothing ever goes into a sprint.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'debrief-jira-'));
process.env.DEBRIEF_HOME = join(TMP, 'home');
process.env.FAKE_VIDEO = join(TMP, 'in.mp4');
process.env.FAKE_CLAUDE_LOG = join(TMP, 'claude.log');

const { saveConfig, loadConfig } = await import('../src/config.mjs');
const { Reviews, createApp } = await import('../src/app.mjs');
const { cleanProject, cleanSite, ticketFields } = await import('../src/jira.mjs');

// ---- a stand-in Jira -------------------------------------------------------------------------------------
const jira = { issues: [], attachments: [], assignees: [], rejectLabels: false, n: 0 };
const AUTH = `Basic ${Buffer.from('me@squido.com:secret-token').toString('base64')}`;
const USERS = [
  { accountId: 'acc-brett', displayName: 'Brett Smith', emailAddress: 'brett@squido.com' },
  { accountId: 'acc-sam', displayName: 'Sam Art' },
];
const fakeJira = createServer(async (req, res) => {
  let body = Buffer.alloc(0);
  for await (const c of req) body = Buffer.concat([body, c]);
  const json = (code, v) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(v === undefined ? '' : JSON.stringify(v));
  };
  if (req.headers.authorization !== AUTH) return json(401, { errorMessages: ['Unauthorized'] });
  const u = new URL(req.url, 'http://x');
  if (req.method === 'GET' && u.pathname === '/rest/api/3/myself') return json(200, { displayName: 'Nathaniel' });
  if (req.method === 'GET' && u.pathname === '/rest/api/3/project/ZQ') return json(200, { key: 'ZQ', name: 'ZQuest' });
  if (req.method === 'GET' && u.pathname.startsWith('/rest/api/3/project/')) return json(404, { errorMessages: ['No project'] });
  if (req.method === 'GET' && u.pathname === '/rest/api/3/user/assignable/search') {
    assert.equal(u.searchParams.get('project'), 'ZQ');
    const q = u.searchParams.get('query').toLowerCase();
    return json(200, USERS.filter((x) => x.displayName.toLowerCase().includes(q) || x.emailAddress?.includes(q)));
  }
  if (req.method === 'POST' && u.pathname === '/rest/api/3/issue') {
    const { fields } = JSON.parse(body);
    if (jira.rejectLabels && fields.labels) return json(400, { errors: { labels: 'Field \'labels\' cannot be set.' } });
    const key = `ZQ-${++jira.n}`;
    jira.issues.push({ key, fields });
    return json(201, { id: String(jira.n), key });
  }
  let m;
  if (req.method === 'POST' && (m = u.pathname.match(/^\/rest\/api\/3\/issue\/(ZQ-\d+)\/attachments$/))) {
    jira.attachments.push({ key: m[1], token: req.headers['x-atlassian-token'], type: req.headers['content-type'], jpeg: body.includes(Buffer.from([0xff, 0xd8, 0xff])) });
    return json(200, []);
  }
  if (req.method === 'PUT' && (m = u.pathname.match(/^\/rest\/api\/3\/issue\/(ZQ-\d+)\/assignee$/))) {
    jira.assignees.push({ key: m[1], ...JSON.parse(body) });
    return json(204);
  }
  return json(404, { errorMessages: ['Not here'] });
});

let server;
let base;
const call = async (path, body) => {
  const res = await fetch(`${base}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
async function review(url = 'https://youtu.be/abc123') {
  const { id } = (await call('/api/reviews', { url })).body;
  for (let k = 0; k < 600; k++) {
    const s = (await call(`/api/reviews/${id}`)).body;
    if (s.status === 'failed') throw new Error(s.error);
    if (s.status === 'done') return { id, r: s.result };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out');
}
const item = (r, title) => r.feedback.find((f) => f.title === title);

before(async () => {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=30', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', process.env.FAKE_VIDEO]);
  writeFileSync(join(TMP, 'm.bin'), 'x');
  await new Promise((r) => fakeJira.listen(0, '127.0.0.1', r));
  saveConfig({
    ytDlp: join(ROOT, 'testdata/fake-ytdlp.mjs'),
    claudeBin: join(ROOT, 'testdata/fake-claude.mjs'),
    whisperCli: join(ROOT, 'testdata/fake-whisper.mjs'),
    whisperModel: join(TMP, 'm.bin'),
    frameBudget: 6,
    jiraBaseUrl: `http://127.0.0.1:${fakeJira.address().port}`,
    team: [
      { discord: 'brett', about: 'combat, gameplay, stagger, parry', jira: 'brett@squido.com' },
      { discord: 'sam_art', about: 'art, lighting, fog', jira: 'Sam Art' },
    ],
  });
  let port;
  server = createApp({ reviews: new Reviews(), port: () => port });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});

after(() => {
  server.close();
  fakeJira.close();
  rmSync(TMP, { recursive: true, force: true });
});

test('site and project come from a pasted board link; the token is never sent back', async () => {
  assert.equal(cleanSite('https://squido.atlassian.net/jira/software/projects/ZQ'), 'squido.atlassian.net');
  assert.equal(cleanSite('evil.example.com'), '');
  assert.equal(cleanProject('https://squido.atlassian.net/jira/software/projects/ZQ/boards/1'), 'ZQ');
  assert.equal(cleanProject('zq'), 'ZQ');
  assert.equal(cleanProject('not a key!'), '');
  assert.equal(loadConfig().jiraSite, 'squido.atlassian.net', 'Squido\'s site is the default');
  assert.equal(loadConfig().jiraProject, 'ZQ');

  assert.match((await call('/api/jira')).body.error, /Fill in/, 'not set up yet');
  assert.equal((await call('/api/settings', { jiraSite: 'https://evil.example.com' })).status, 400, 'the token only ever goes to atlassian.net');
  const s = await call('/api/settings', { jiraSite: 'https://squido.atlassian.net/jira/software/projects/ZQ', jiraProject: 'https://squido.atlassian.net/jira/software/projects/ZQ', jiraEmail: 'me@squido.com', jiraToken: 'wrong' });
  assert.equal(s.body.jiraProject, 'ZQ');
  assert.equal(s.body.jiraTokenSet, true);
  assert.equal(s.body.jiraToken, undefined);
  assert.doesNotMatch(JSON.stringify((await call('/api/settings')).body), /wrong/);
  assert.match((await call('/api/jira')).body.error, /didn't accept your email and API token/);
  await call('/api/settings', { jiraToken: 'secret-token' });
  assert.equal((await call('/api/settings', { jiraToken: '' })).body.jiraTokenSet, true, 'a blank box keeps the saved token');
  assert.deepEqual((await call('/api/jira')).body, { ok: true, text: 'Connected as Nathaniel to ZQ (ZQuest).' });
});

test('🔴 items become Tasks in the backlog as the review finishes, assigned and linked in the note', async () => {
  const { id, r } = await review();
  assert.equal(jira.issues.length, 1, 'only the one 🔴 item');
  const [issue] = jira.issues;
  const fog = item(r, 'Archers invisible against fog');
  assert.equal(fog.priority, 'high');
  assert.deepEqual(fog.jira, { key: 'ZQ-1', url: 'https://squido.atlassian.net/browse/ZQ-1' });
  assert.deepEqual(Object.keys(issue.fields).sort(), ['assignee', 'description', 'issuetype', 'labels', 'project', 'summary'], 'no sprint field, so it lands in the backlog');
  assert.deepEqual(issue.fields.project, { key: 'ZQ' });
  assert.deepEqual(issue.fields.issuetype, { name: 'Task' });
  assert.equal(issue.fields.summary, 'Archers invisible against fog');
  assert.deepEqual(issue.fields.assignee, { accountId: 'acc-sam' }, 'Claude gave it to sam_art; their Jira name found the account');
  const desc = JSON.stringify(issue.fields.description);
  assert.match(desc, /Raise rim light\./);
  assert.match(desc, /Cannot see them\./);
  assert.match(desc, /https:\/\/youtu\.be\/abc123\?t=\d+/);
  assert.deepEqual(jira.attachments, [{ key: 'ZQ-1', token: 'no-check', type: jira.attachments[0].type, jpeg: true }]);
  assert.match(jira.attachments[0].type, /^multipart\/form-data/);
  assert.match(r.messages[0], /\*\*Archers invisible against fog\*\* · \*Art\* → @sam_art · \[ZQ-1\]\(<https:\/\/squido\.atlassian\.net\/browse\/ZQ-1>\)/);
  assert.equal(r.jira, true);

  // The others on click; asking twice doesn't make a second ticket.
  const stagger = item(r, 'Stagger needs a stronger tell');
  const made = await call(`/api/reviews/${id}/jira`, { indexes: [stagger.index, fog.index] });
  assert.deepEqual(made.body.created, ['ZQ-2']);
  assert.deepEqual(jira.issues[1].fields.assignee, { accountId: 'acc-brett' });
  assert.equal(jira.issues.length, 2);
  assert.match(made.body.messages[0], /Stagger needs a stronger tell\*\* · \*Gameplay\* → @brett · \[ZQ-2\]/);

  // Reassigning in Debrief moves the ticket too; unassigning clears it.
  const moved = await call(`/api/reviews/${id}/assign`, { index: fog.index, assignee: 'brett' });
  assert.equal(moved.body.warning, '');
  assert.deepEqual(jira.assignees.at(-1), { key: 'ZQ-1', accountId: 'acc-brett' });
  await call(`/api/reviews/${id}/assign`, { index: fog.index, assignee: '' });
  assert.deepEqual(jira.assignees.at(-1), { key: 'ZQ-1', accountId: null });

  // Unassigned items make unassigned tickets; Jira refusing labels doesn't stop the ticket.
  jira.rejectLabels = true;
  const bogus = item(r, 'Bogus area item');
  const third = await call(`/api/reviews/${id}/jira`, { indexes: [bogus.index] });
  jira.rejectLabels = false;
  assert.deepEqual(third.body.created, ['ZQ-3']);
  assert.equal(jira.issues[2].fields.labels, undefined);
  assert.equal(jira.issues[2].fields.assignee, undefined);
});

test('problems are saved on the item and can be retried; someone with no Jira name is flagged', async () => {
  saveConfig({ jiraAutoHigh: false, team: [{ discord: 'brett', about: 'combat, gameplay' }, { discord: 'sam_art', about: 'art, fog', jira: 'Nobody Here' }] });
  const before = jira.issues.length;
  const { id, r } = await review();
  assert.equal(jira.issues.length, before, 'automatic tickets can be switched off');
  const fog = item(r, 'Archers invisible against fog');
  const stagger = item(r, 'Stagger needs a stronger tell');

  saveConfig({ jiraToken: 'expired' });
  const failed = await call(`/api/reviews/${id}/jira`, { indexes: [fog.index] });
  assert.match(failed.body.problems[0], /didn't accept/);
  assert.match(item(failed.body, 'Archers invisible against fog').jiraError, /didn't accept/);

  saveConfig({ jiraToken: 'secret-token' });
  const ok = await call(`/api/reviews/${id}/jira`, { indexes: [fog.index, stagger.index] });
  assert.equal(ok.body.created.length, 2);
  const fogAfter = item(ok.body, 'Archers invisible against fog');
  assert.equal(fogAfter.jiraError, '');
  assert.match(fogAfter.jira.warning, /couldn't find "Nobody Here" in Jira/);
  assert.match(item(ok.body, 'Stagger needs a stronger tell').jira.warning, /@brett has no Jira name/);
  assert.equal(jira.issues.at(-1).fields.assignee, undefined);
  saveConfig({ jiraToken: '' });
  assert.match((await call(`/api/reviews/${id}/jira`, { indexes: [0] })).body.error, /Set up Jira/);
});

test('ticket text is simple: the change, why, and a link to the moment', () => {
  const f = { t: 75, title: 'Fog hides archers', change: 'Raise rim light.', why: 'Can\'t see them.' };
  const drive = ticketFields(f, { title: 'Playtest', source: { kind: 'drive', url: 'https://drive.google.com/file/d/x/view' } });
  assert.equal(drive.summary, 'Fog hides archers');
  assert.deepEqual(drive.description.content.map((p) => p.content.map((c) => c.text).join('')), ['Raise rim light.', 'Why: Can\'t see them.', 'Video: Playtest at 1:15']);
  assert.equal(drive.description.content[2].content[1].marks[0].attrs.href, 'https://drive.google.com/file/d/x/view');
  assert.equal(ticketFields({ t: 1, title: 'Only a title' }, {}).description.content[0].content[0].text, 'Only a title');
});
