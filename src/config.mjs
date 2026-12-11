// Settings in ~/.debrief/config.json. Everything has a sensible default; the app's Settings panel edits the common ones.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { debriefHome } from './util.mjs';

export const DEFAULTS = {
  port: 4747,
  model: 'sonnet',
  // Discord's message limit: 2,000 characters, or 4,000 with Nitro.
  messageLimit: 2000,
  // Names and terms Whisper and Claude should spell right (characters, places, mechanics).
  glossary: [],
  // Who works on what: [{discord: "brett", id: "optional Discord user ID", about: "combat, enemy AI, …"}].
  team: [],
  // Jira Cloud. Tickets are created as you, with your Atlassian email and an API token, as Tasks in the backlog.
  jiraSite: 'squido.atlassian.net',
  jiraProject: 'ZQ',
  jiraEmail: '',
  jiraToken: '',
  // Make tickets for 🔴 items as soon as a review finishes.
  jiraAutoHigh: true,
  projectName: '',
  departments: [],
  guidance: '',
  language: 'en',
  frameBudget: 60,
  speechAnchoredFrames: true,
  longVideoMinutes: 30,
  chapterLength: 900,
  whisperDir: '',
  whisperVad: true,
  cacheRetentionDays: 14,
  allowedHosts: [],
  claudeProfiles: [],
  youtubeCookiesFromBrowser: '',
};

export const configPath = () => process.env.DEBRIEF_CONFIG || join(debriefHome(), 'config.json');

function readJson(path) {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${err.message}`);
  }
}

export function loadConfig(path = configPath()) {
  return { ...DEFAULTS, ...readJson(path) };
}

/** Merge a patch into the saved config (only the keys given), keeping anything the user added by hand. */
export function saveConfig(patch, path = configPath()) {
  const next = { ...readJson(path), ...patch };
  for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k];
  mkdirSync(join(path, '..'), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {}
  return loadConfig(path);
}
