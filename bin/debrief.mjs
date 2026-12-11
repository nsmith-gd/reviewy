#!/usr/bin/env node
// Debrief CLI. `debrief` opens the app; everything else is setup and troubleshooting.
import { parseArgs } from 'node:util';
import { autoTickets, parseLink, projectFrom, startApp } from '../src/app.mjs';
import { configPath, loadConfig, saveConfig } from '../src/config.mjs';
import { diagnoseTranscript } from '../src/diagnose.mjs';
import { doctor, installWhisper } from '../src/doctor.mjs';
import { loadCachedJob, reviewOne } from '../src/pipeline/review.mjs';
import { pasteMessages } from '../src/render/paste.mjs';
import { newId } from '../src/util.mjs';
import { VERSION } from '../src/version.mjs';

const HELP = `debrief ${VERSION}: paste a YouTube or Google Drive link, get review notes for Discord

Usage:
  debrief                         Open Debrief in your browser
  debrief <link> [--context "…"]  Review a video right here in the terminal

Setup and troubleshooting:
  debrief doctor [--deep]         Check what's installed (--deep also tests your Claude login)
  debrief whisper install         Download Whisper (speech to text) and its model
  debrief transcribe <link>       Diagnose a bad transcript
  debrief config [key] [value]    Show or change a setting

Docs: README.md`;

const [cmd, ...rest] = process.argv.slice(2);
const opts = (spec) => parseArgs({ args: rest, options: spec, allowPositionals: true });

function parseValue(v) {
  if (v === 'true' || v === 'false') return v === 'true';
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (/^[[{]/.test(v)) return JSON.parse(v);
  return v;
}

/** `debrief <link>`: run one review with progress on the terminal, then print the Discord messages. */
async function reviewInTerminal(url, args) {
  const { values } = parseArgs({ args, options: { context: { type: 'string' } }, allowPositionals: true });
  const cfg = loadConfig();
  const { source, error } = parseLink(url, cfg);
  if (error) throw new Error(error);
  const ac = new AbortController();
  process.on('SIGINT', () => ac.abort());
  let last = '';
  const id = `${new Date().toISOString().slice(0, 10)}-${newId(4)}`;
  await reviewOne(
    { id, source, context: values.context || '', frames: true, project: projectFrom(cfg) },
    {
      cfg,
      signal: ac.signal,
      progress: (stage, p = {}) => {
        const line = `${p.text || stage}${p.pct > 0 && p.pct < 1 ? ` ${Math.round(p.pct * 100)}%` : ''}`;
        if (line !== last) process.stderr.write(`\r\x1b[K${line}`);
        last = line;
      },
    },
  );
  const tickets = await autoTickets(id, cfg);
  process.stderr.write('\r\x1b[K');
  for (const p of tickets?.problems || []) console.error(`Jira: ${p}`);
  const { review, meta, dir } = loadCachedJob(cfg, id);
  const msgs = pasteMessages(review, meta, { limit: cfg.messageLimit, team: projectFrom(cfg).team });
  msgs.forEach((m, i) => {
    if (msgs.length > 1) console.log(`\n───── message ${i + 1} of ${msgs.length} ─────`);
    console.log(m);
  });
  console.error(`\nSaved in ${dir}. Run \`debrief\` for copy buttons and key frames.`);
}

try {
  if (!cmd) {
    await startApp();
  } else if (/^https?:\/\//i.test(cmd)) {
    await reviewInTerminal(cmd, rest);
  } else {
    switch (cmd) {
      case 'open':
      case 'app':
        await startApp();
        break;
      case 'doctor': {
        const { values } = opts({ deep: { type: 'boolean' } });
        process.exitCode = (await doctor(values)) ? 0 : 1;
        break;
      }
      case 'whisper': {
        const { values, positionals } = opts({ model: { type: 'string' }, 'no-vad': { type: 'boolean' } });
        if (positionals[0] !== 'install') throw new Error('Usage: debrief whisper install [--model large-v3-turbo-q8_0|small|base…] [--no-vad]');
        await installWhisper({ model: values.model, vad: !values['no-vad'] });
        break;
      }
      case 'transcribe': {
        const { values, positionals } = opts({ language: { type: 'string' }, glossary: { type: 'string' }, keep: { type: 'boolean' } });
        if (!positionals[0]) throw new Error('Usage: debrief transcribe <youtube link | drive link | video file>');
        await diagnoseTranscript(positionals[0], { language: values.language, glossary: (values.glossary || '').split(',').map((x) => x.trim()).filter(Boolean), keep: values.keep });
        break;
      }
      case 'config': {
        const [key, value] = rest;
        if (!key) {
          const cfg = loadConfig();
          console.log(`${configPath()}\n${JSON.stringify({ ...cfg, jiraToken: cfg.jiraToken ? '(saved)' : '' }, null, 2)}`);
        }
        else if (value === undefined) console.log(JSON.stringify(loadConfig()[key], null, 2));
        else {
          saveConfig({ [key]: parseValue(value) });
          console.log(`Set ${key}.`);
        }
        break;
      }
      case 'version':
      case '--version':
      case '-v':
        console.log(VERSION);
        break;
      default:
        console.log(HELP);
        if (cmd !== 'help' && cmd !== '--help' && cmd !== '-h') process.exitCode = 1;
    }
  }
} catch (err) {
  console.error(`\ndebrief: ${err.cancelled ? 'Cancelled.' : err.message}`);
  process.exit(1);
}
