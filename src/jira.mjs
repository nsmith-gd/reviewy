// Jira Cloud: turn feedback items into Tasks in the backlog, using the reviewer's own Atlassian email and API token.
// Tickets never get a sprint, so they land in the backlog. The token only ever goes to an *.atlassian.net site.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { timeLink } from './pipeline/fetch.mjs';
import { findMember } from './team.mjs';
import { clip, fmtTime } from './util.mjs';

const SITE = /^[a-z0-9][a-z0-9-]*\.atlassian\.net$/;
export const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,9}$/;

/** "https://squido.atlassian.net/jira/software/projects/ZQ" or "squido.atlassian.net" → "squido.atlassian.net". */
export function cleanSite(v) {
  const s = String(v || '').trim().toLowerCase().replace(/^https?:\/\//, '').split(/[/?#]/)[0];
  return SITE.test(s) ? s : '';
}
/** Pull a project key out of a pasted board link, or take it as typed. */
export function cleanProject(v) {
  const s = String(v || '').trim();
  const m = s.match(/projects\/([A-Za-z][A-Za-z0-9_]{1,9})(?:[/?#]|$)/);
  const key = (m ? m[1] : s).toUpperCase();
  return PROJECT_KEY.test(key) ? key : '';
}

export function jiraReady(cfg) {
  return Boolean(baseUrl(cfg) && cleanProject(cfg.jiraProject) && cfg.jiraEmail && cfg.jiraToken);
}

function baseUrl(cfg) {
  // jiraBaseUrl is a test hook: only a loopback http address is accepted besides the real site.
  if (cfg.jiraBaseUrl && /^http:\/\/127\.0\.0\.1:\d+$/.test(cfg.jiraBaseUrl)) return cfg.jiraBaseUrl;
  const site = cleanSite(cfg.jiraSite);
  return site ? `https://${site}` : '';
}
export const browseUrl = (cfg, key) => `https://${cleanSite(cfg.jiraSite) || 'jira'}/browse/${key}`;

class JiraError extends Error {}

async function call(cfg, method, path, { body, form, signal } = {}) {
  const headers = {
    authorization: `Basic ${Buffer.from(`${cfg.jiraEmail}:${cfg.jiraToken}`).toString('base64')}`,
    accept: 'application/json',
  };
  if (body) headers['content-type'] = 'application/json';
  if (form) headers['x-atlassian-token'] = 'no-check';
  let res;
  try {
    res = await fetch(`${baseUrl(cfg)}${path}`, { method, headers, body: form || (body ? JSON.stringify(body) : undefined), signal: signal || AbortSignal.timeout(30_000), redirect: 'error' });
  } catch (err) {
    throw new JiraError(`Couldn't reach Jira (${cleanSite(cfg.jiraSite) || 'no site set'}): ${err.cause?.code || err.message}`);
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {}
  if (res.ok) return data;
  if (res.status === 401) throw new JiraError('Jira didn\'t accept your email and API token. Check them in Settings → Jira.');
  const detail = [...(data?.errorMessages || []), ...Object.entries(data?.errors || {}).map(([k, v]) => `${k}: ${v}`)].join('; ');
  throw Object.assign(new JiraError(`Jira said ${res.status}${detail ? `: ${detail}` : ''}`), { status: res.status, fields: Object.keys(data?.errors || {}) });
}

/** Check the connection: who you are and that the project exists. */
export async function testJira(cfg) {
  if (!jiraReady(cfg)) return { ok: false, error: 'Fill in the Jira site, project, your Atlassian email and an API token.' };
  try {
    const me = await call(cfg, 'GET', '/rest/api/3/myself');
    const project = cleanProject(cfg.jiraProject);
    const p = await call(cfg, 'GET', `/rest/api/3/project/${project}`).catch((err) => {
      throw new JiraError(err.status === 404 ? `Can't find project ${project}, or you can't see it.` : err.message);
    });
    return { ok: true, text: `Connected as ${me.displayName} to ${p.key} (${p.name}).` };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** A team member's Jira account id, found by the name or email on their team entry. Cached per run. */
const accountCache = new Map();
export async function findAccount(cfg, query) {
  const q = String(query || '').trim();
  if (!q) return null;
  const project = cleanProject(cfg.jiraProject);
  const key = `${baseUrl(cfg)}|${project}|${q.toLowerCase()}`;
  if (accountCache.has(key)) return accountCache.get(key);
  const users = (await call(cfg, 'GET', `/rest/api/3/user/assignable/search?project=${project}&query=${encodeURIComponent(q)}&maxResults=20`)) || [];
  const lower = q.toLowerCase();
  const hit = users.find((u) => u.emailAddress?.toLowerCase() === lower) || users.find((u) => u.displayName?.toLowerCase() === lower) || (users.length === 1 ? users[0] : null);
  const id = hit?.accountId || null;
  accountCache.set(key, id);
  return id;
}

// Atlassian Document Format, just paragraphs, bold and links.
const txt = (text, marks) => (text ? [{ type: 'text', text, ...(marks ? { marks } : {}) }] : []);
const para = (...parts) => ({ type: 'paragraph', content: parts.flat() });

/** Title and description for one feedback item. */
export function ticketFields(f, meta = {}) {
  const content = [];
  if (f.change) content.push(para(txt(f.change)));
  if (f.why) content.push(para(txt('Why: ', [{ type: 'strong' }]), txt(f.why)));
  const link = timeLink(meta.source, f.t) || meta.source?.url;
  if (link) content.push(para(txt('Video: ', [{ type: 'strong' }]), txt(`${meta.title || 'review video'} at ${fmtTime(f.t)}`, [{ type: 'link', attrs: { href: link } }])));
  if (!content.length) content.push(para(txt(f.title)));
  return {
    summary: clip(String(f.title || f.change).replace(/\s+/g, ' '), 250),
    description: { type: 'doc', version: 1, content },
  };
}

/**
 * Create one Task in the project's backlog. Returns {key, url, warning?}. Optional fields Jira rejects (labels, an
 * assignee it won't take) are dropped and the ticket is created anyway.
 */
export async function createTicket(cfg, f, meta, { team = [], framesDir = '' } = {}) {
  const project = cleanProject(cfg.jiraProject);
  const fields = { project: { key: project }, issuetype: { name: 'Task' }, ...ticketFields(f, meta), labels: ['debrief'] };
  const warnings = [];
  const member = f.assignee ? findMember(team, f.assignee) : null;
  if (member) {
    const id = member.jira ? await findAccount(cfg, member.jira).catch(() => null) : null;
    if (id) fields.assignee = { accountId: id };
    else warnings.push(member.jira ? `couldn't find "${member.jira}" in Jira, so it's unassigned there` : `@${member.discord} has no Jira name on the team list, so it's unassigned there`);
  }
  let created;
  try {
    created = await call(cfg, 'POST', '/rest/api/3/issue', { body: { fields } });
  } catch (err) {
    const optional = (err.fields || []).filter((k) => k === 'labels' || k === 'assignee');
    if (err.status !== 400 || !optional.length || optional.length !== err.fields.length) {
      if (err.fields?.includes('issuetype')) throw new JiraError(`Project ${project} doesn't have a Task issue type.`);
      throw err;
    }
    for (const k of optional) delete fields[k];
    if (optional.includes('assignee')) warnings.push('Jira wouldn\'t take that assignee, so it\'s unassigned there');
    created = await call(cfg, 'POST', '/rest/api/3/issue', { body: { fields } });
  }
  // The frame that shows it, if there is one. A failed upload doesn't undo the ticket.
  const frame = f.frame && framesDir ? join(framesDir, f.frame) : '';
  if (frame && /^f\d{3}\.jpg$/.test(f.frame) && existsSync(frame)) {
    const form = new FormData();
    form.append('file', new Blob([readFileSync(frame)], { type: 'image/jpeg' }), `${created.key}-${fmtTime(f.t).replace(':', 'm')}s.jpg`);
    await call(cfg, 'POST', `/rest/api/3/issue/${created.key}/attachments`, { form }).catch(() => warnings.push('the frame didn\'t attach'));
  }
  return { key: created.key, url: browseUrl(cfg, created.key), ...(warnings.length ? { warning: warnings.join('; ') } : {}) };
}

/** Point an existing ticket at someone else (or nobody) after a reassignment in Debrief. Returns a warning or ''. */
export async function syncAssignee(cfg, key, member) {
  try {
    const id = member?.jira ? await findAccount(cfg, member.jira) : null;
    await call(cfg, 'PUT', `/rest/api/3/issue/${key}/assignee`, { body: { accountId: id } });
    if (member && !id) return `${key} is unassigned in Jira: ${member.jira ? `couldn't find "${member.jira}"` : `@${member.discord} has no Jira name on the team list`}.`;
    return '';
  } catch (err) {
    return `Couldn't update ${key} in Jira: ${err.message}`;
  }
}
