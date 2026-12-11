// End to end: the local app over HTTP and `debrief <link>` in a terminal, with real ffmpeg and stand-ins for
// yt-dlp, whisper-cli and claude (testdata/).
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'debrief-app-'));
const HOME = join(TMP, 'home');
process.env.DEBRIEF_HOME = HOME;
const video = join(TMP, 'in.mp4');
process.env.FAKE_VIDEO = video;
process.env.FAKE_CLAUDE_LOG = join(TMP, 'claude.log');
const model = join(TMP, 'ggml-tiny.bin');

const { saveConfig, loadConfig } = await import('../src/config.mjs');
const { Reviews, createApp } = await import('../src/app.mjs');

let server;
let base;
let host;

const call = async (path, { method = 'GET', body, headers = {} } = {}) => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
  const type = res.headers.get('content-type') || '';
  return { status: res.status, type, body: type.includes('json') ? await res.json() : await res.arrayBuffer() };
};
async function until(fn, timeoutMs = 60_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 100));
  }
}

before(async () => {
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=10:duration=30', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', video]);
  writeFileSync(model, 'not a real model');
  saveConfig({
    ytDlp: join(ROOT, 'testdata/fake-ytdlp.mjs'),
    claudeBin: join(ROOT, 'testdata/fake-claude.mjs'),
    whisperCli: join(ROOT, 'testdata/fake-whisper.mjs'),
    whisperModel: model,
    frameBudget: 6,
    glossary: ['Spittoony'],
  });
  let port;
  server = createApp({ reviews: new Reviews(), port: () => port });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
  host = `127.0.0.1:${port}`;
});

after(() => {
  server.close();
  rmSync(TMP, { recursive: true, force: true });
});

test('the page loads and only this computer can use the API', async () => {
  const page = await call('/');
  assert.equal(page.status, 200);
  assert.match(Buffer.from(page.body).toString(), /<title>Debrief<\/title>/);
  assert.equal((await call('/api/hello')).body.app, 'debrief');
  // A page on another site (or a DNS-rebinding hostname) is refused.
  assert.equal((await call('/api/reviews', { method: 'POST', body: { url: 'https://youtu.be/abc123' }, headers: { origin: 'https://evil.example' } })).status, 403);
  const rebind = await new Promise((resolve) => {
    execFile(process.execPath, ['-e', `require('http').get({host:'127.0.0.1',port:${server.address().port},path:'/api/hello',headers:{host:'evil.example'}},r=>{console.log(r.statusCode)})`], (e, out) => resolve(out.trim()));
  });
  assert.equal(rebind, '403');
  // Form posts (no preflight) are refused: JSON only.
  const form = await fetch(`${base}/api/reviews`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"url":"https://youtu.be/abc123"}' });
  assert.equal(form.status, 415);
  assert.equal(host.startsWith('127.0.0.1:'), true);
});

test('bad links get a plain answer', async () => {
  for (const url of ['', 'not a link', 'https://example.com/video.mp4', 'file:///etc/passwd']) {
    const r = await call('/api/reviews', { method: 'POST', body: { url } });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /YouTube or Google Drive/);
  }
});

test('paste a link, get Discord messages, key frames and a transcript', async () => {
  const r = await call('/api/reviews', { method: 'POST', body: { url: 'https://www.youtube.com/watch?v=abc123', context: 'camp 3 combat' } });
  assert.equal(r.status, 200);
  const { id } = r.body;
  // Progress is streamed as server-sent events.
  const events = [];
  const ac = new AbortController();
  const stream = fetch(`${base}/api/reviews/${id}/events`, { signal: ac.signal }).then(async (res) => {
    const dec = new TextDecoder();
    for await (const chunk of res.body) for (const m of dec.decode(chunk).matchAll(/^data: (.+)$/gm)) events.push(JSON.parse(m[1]));
  }).catch(() => {});
  const done = await until(async () => {
    const s = (await call(`/api/reviews/${id}`)).body;
    if (s.status === 'failed') throw new Error(s.error);
    return s.status === 'done' && s;
  });
  ac.abort();
  await stream;
  const stages = new Set(events.map((e) => e.stage));
  for (const s of ['downloading', 'transcribing', 'frames', 'reviewing', 'done']) assert.ok(stages.has(s), `stage ${s}`);
  assert.equal(done.title, 'Camp 3 combat pass');

  const { messages, frames, transcript, markdown } = done.result;
  assert.equal(messages.length, 1);
  assert.ok(messages[0].length <= 2000);
  assert.match(messages[0], /^## 🎬 Camp 3 combat pass/);
  assert.match(messages[0], /🔴 \[0:\d\d\]\(<https:\/\/youtu\.be\/abc123\?t=\d+>\) \*\*Archers invisible against fog\*\* · \*Art\*/);
  assert.match(messages[0], /\*\*I1\*\* Players learn the parry window/);
  assert.match(transcript, /\[0:16\] The archers are lost/);
  assert.match(markdown, /## Feedback/);
  assert.ok(frames.length >= 1);
  const img = await call(`/api/reviews/${id}/frames/${frames[0].name}`);
  assert.equal(img.type, 'image/jpeg');
  assert.equal(Buffer.from(img.body)[0], 0xff);
  assert.equal((await call(`/api/reviews/${id}/frames/..%2fmeta.json`)).status, 404);

  // The glossary and the focus note reached Whisper and Claude; the video file is gone afterwards.
  const prompt = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n')[0]).prompt;
  assert.match(prompt, /camp 3 combat/);
  assert.match(prompt, /Spittoony/);
  const dir = join(HOME, 'cache', id);
  assert.ok(!readdirSync(dir).some((f) => f.startsWith('source.')));

  // It's listed under recent reviews and still opens from the cache later.
  assert.equal((await call('/api/reviews')).body[0].id, id);
  const fresh = new Reviews();
  assert.equal(fresh.snapshot(id).result.messages[0], messages[0]);
});

test('settings save, and the message size follows them', async () => {
  const s = await call('/api/settings', { method: 'POST', body: { glossary: [' Ash ', '', 'Pumetschka'], model: 'opus', messageLimit: 4000, evil: 'x', claudeBin: '/bin/sh' } });
  assert.deepEqual(s.body.glossary, ['Ash', 'Pumetschka']);
  assert.equal(s.body.model, 'opus');
  assert.equal(loadConfig().messageLimit, 4000);
  assert.equal(loadConfig().evil, undefined);
  assert.match(loadConfig().claudeBin, /fake-claude/, 'only known settings can be changed from the page');
  assert.equal((await call('/api/settings', { method: 'POST', body: { messageLimit: 99999, model: 'gpt' } })).body.messageLimit, 4000);
  saveConfig({ model: 'sonnet', messageLimit: 2000 });
});

test('the team is saved from the page, used to assign feedback, and items can be reassigned', async () => {
  const saved = await call('/api/settings', { method: 'POST', body: { team: [
    { discord: '@brett', id: '123456789012345678', about: 'combat, enemy AI, hit reactions' },
    { discord: 'sam_art', id: 'abc', about: 'environment art, lighting, fog' },
    { discord: '', about: 'ignored' },
  ] } });
  assert.deepEqual(saved.body.team, [
    { discord: 'brett', id: '123456789012345678', about: 'combat, enemy AI, hit reactions' },
    { discord: 'sam_art', about: 'environment art, lighting, fog' },
  ]);

  const { id } = (await call('/api/reviews', { method: 'POST', body: { url: 'https://youtu.be/abc123' } })).body;
  const done = await until(async () => {
    const s = (await call(`/api/reviews/${id}`)).body;
    if (s.status === 'failed') throw new Error(s.error);
    return s.status === 'done' && s;
  });
  // Claude saw the roster, and its picks came back (a name not on the team was dropped).
  const log = readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n');
  assert.match(JSON.parse(log.at(-1)).prompt, /- sam_art: environment art, lighting, fog/);
  const r = done.result;
  assert.deepEqual(r.team, [{ discord: 'brett', id: '123456789012345678' }, { discord: 'sam_art', id: '' }]);
  const byTitle = Object.fromEntries(r.feedback.map((f) => [f.title, f]));
  assert.equal(byTitle['Archers invisible against fog'].assignee, 'sam_art', 'art goes to the art person');
  assert.equal(byTitle['Stagger needs a stronger tell'].assignee, 'brett');
  assert.equal(byTitle['Bogus area item'].assignee, '');
  assert.match(r.messages[0], /👥 @sam_art ×1 · <@123456789012345678> ×1 · 1 unassigned/);
  assert.match(r.messages[0], /\*\*Archers invisible against fog\*\* · \*Art\* → @sam_art/);
  assert.match(r.messages[0], /\*\*Stagger needs a stronger tell\*\* · \*Gameplay\* → <@123456789012345678>/);

  // Reassign by hand: the note, the saved review and the .md copy all follow.
  const fog = byTitle['Archers invisible against fog'];
  const moved = await call(`/api/reviews/${id}/assign`, { method: 'POST', body: { index: fog.index, assignee: 'brett' } });
  assert.equal(moved.status, 200);
  assert.match(moved.body.messages[0], /\*\*Archers invisible against fog\*\* · \*Art\* → <@123456789012345678>/);
  assert.match(moved.body.messages[0], /👥 <@123456789012345678> ×2 · 1 unassigned/);
  assert.match(readFileSync(join(HOME, 'cache', id, 'review.md'), 'utf8'), /Archers invisible against fog\*\* → <@123456789012345678>/);
  assert.equal((await call(`/api/reviews/${id}/assign`, { method: 'POST', body: { index: fog.index, assignee: '' } })).body.feedback[fog.index].assignee, '');
  // Only people on the team, and only real items.
  assert.match((await call(`/api/reviews/${id}/assign`, { method: 'POST', body: { index: fog.index, assignee: 'mallory' } })).body.error, /isn't on the team/);
  assert.equal((await call(`/api/reviews/${id}/assign`, { method: 'POST', body: { index: 99, assignee: 'brett' } })).status, 400);
  assert.equal((await call('/api/reviews/nope/assign', { method: 'POST', body: { index: 0, assignee: 'brett' } })).status, 400);
  saveConfig({ team: [] });
});

test('a queued review can be cancelled', async () => {
  const reviews = new Reviews();
  reviews.running = { id: 'busy' }; // something else is running, so the next one waits
  const { id } = reviews.start('https://youtu.be/abc123');
  assert.equal(reviews.snapshot(id).status, 'queued');
  assert.equal(reviews.cancel(id), true);
  assert.equal(reviews.snapshot(id).status, 'cancelled');
  assert.equal(reviews.queue.length, 0);
});

test('`debrief <link>` prints the note in the terminal', async () => {
  const out = await new Promise((resolve, reject) => {
    execFile(process.execPath, [join(ROOT, 'bin/debrief.mjs'), 'https://youtu.be/abc123', '--context', 'quick pass'], { env: process.env, timeout: 60_000 }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve({ stdout, stderr })));
  });
  assert.match(out.stdout, /^## 🎬 Camp 3 combat pass/m);
  assert.match(out.stdout, /Archers invisible against fog/);
  assert.match(out.stderr, /Saved in /);
  assert.ok(existsSync(join(HOME, 'cache')));
});

test('audio from every track is mixed (mic on a second track is not lost)', async () => {
  const { extractAudio, probe, audioStats } = await import('../src/pipeline/media.mjs');
  const two = join(TMP, 'two.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3', '-t', '3', '-map', '0:a', '-map', '1:a', '-c:a', 'pcm_s16le', two]);
  const info = await probe(two);
  assert.equal(info.audioStreams, 2);
  const wav = await extractAudio(two, join(TMP, 'two.wav'), { audioStreams: info.audioStreams });
  const st = await audioStats(wav);
  assert.ok(st.maxDb > -20, `second track is audible (peak ${st.maxDb} dB)`);
});
