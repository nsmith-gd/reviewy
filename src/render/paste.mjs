// A review as plain Discord messages you copy and paste: Discord markdown, each message under the character limit
// (2,000, or 4,000 with Nitro), and an item is never cut between two messages.
import { timeLink } from '../pipeline/fetch.mjs';
import { mention } from '../team.mjs';
import { clip, fmtTime } from '../util.mjs';

const PRI_ICON = { high: '🔴', normal: '🟡', low: '⚪' };
const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);

/** A timestamp: a YouTube link that jumps to that moment (<…> stops Discord embedding a preview per link), else code. */
function stamp(source, t) {
  const link = timeLink(source, t);
  return link ? `[${fmtTime(t)}](<${link}>)` : `\`${fmtTime(t)}\``;
}

// Keep pasted text from turning into pings or breaking the layout.
const defuse = (s) => String(s || '').replace(/@(everyone|here)/g, '@\u200b$1').replace(/<@/g, '<\u200b@').trim();
const safe = (s) => defuse(s).replace(/\s*\n+\s*/g, ' ');

export function feedbackItem(f, source, team = []) {
  const who = f.assignee ? ` → ${mention(team, f.assignee)}` : '';
  const ticket = f.jira?.key ? ` · [${f.jira.key}](<${f.jira.url}>)` : '';
  const head = `- ${PRI_ICON[f.priority] || '🟡'} ${stamp(source, f.t)} **${safe(f.title)}** · *${cap(f.area)}*${f.source === 'seen' ? ' 👁' : ''}${who}${ticket}`;
  const sub = [];
  if (f.change) sub.push(`  - ${safe(f.change)}`);
  if (f.why) sub.push(`  - Why: ${safe(f.why)}${f.intention ? ` (${f.intention.toUpperCase()})` : ''}`);
  else if (f.intention) sub.push(`  - Supports ${f.intention.toUpperCase()}`);
  return [head, ...sub].join('\n');
}
export function intentionItem(i) {
  return `- **${i.id.toUpperCase()}** ${safe(i.statement)} *(${i.source === 'said' ? 'said' : 'seen'} at ${fmtTime(i.t)})*`;
}
export function noteItem(n, source) {
  return `- ${stamp(source, n.t)} ${safe(n.text)} · *${cap(n.area)}*${n.source === 'seen' ? ' 👁' : ''}`;
}

/**
 * The review as Discord messages, in order. Each is ≤ limit characters.
 * meta: {title, duration, source}. team: the roster, to turn assignees into mentions.
 */
export function pasteMessages(review, meta = {}, { limit = 2000, team = [] } = {}) {
  const src = meta.source;
  const high = review.feedback.filter((f) => f.priority === 'high').length;
  const facts = [
    meta.duration ? fmtTime(meta.duration) : null,
    `${review.feedback.length} feedback${high ? ` (${high} 🔴)` : ''}`,
    src?.url ? `[Watch](<${src.url}>)` : null,
  ].filter(Boolean);

  // Blocks in order. `section` marks which heading a block sits under, so a continuation can repeat it.
  const blocks = [];
  const add = (text, section = null, heading = false) => blocks.push({ text, section, heading });
  add(`## 🎬 ${safe(meta.title) || 'Video review'}\n-# ${facts.join(' · ')}`);
  const who = assignmentLine(review.feedback, team);
  if (who) add(who);
  if (review.commentaryUsable === false) add('-# ⚠️ The spoken commentary was missing or unusable, so these notes lean on the picture.');
  add(`**Summary**\n${defuse(review.summary) || '—'}`);
  const section = (name, items) => {
    if (!items.length) return;
    add(`### ${name}`, name, true);
    for (const it of items) add(it, name);
  };
  section('Feedback', review.feedback.map((f) => feedbackItem(f, src, team)));
  section('Intentions', review.intentions.map(intentionItem));
  section('Notes', review.notes.map((n) => noteItem(n, src)));
  const seen = [...review.feedback, ...review.notes].some((x) => x.source === 'seen');
  add(`-# ${seen ? '👁 = seen in the video, not said · ' : ''}Reviewed with Debrief`);

  const messages = [];
  let cur = '';
  let curSection = null;
  const push = () => {
    if (cur.trim()) messages.push(cur.trim());
    cur = '';
  };
  for (let k = 0; k < blocks.length; k++) {
    const b = blocks[k];
    let text = clip(b.text, limit - 40);
    // A heading travels with its first item.
    if (b.heading && blocks[k + 1]?.section === b.section) {
      const next = clip(blocks[k + 1].text, limit - 40);
      text = `${text}\n${next}`;
      k++;
    }
    const sep = cur ? (b.section && b.section === curSection ? '\n' : '\n\n') : '';
    if (cur && cur.length + sep.length + text.length > limit) {
      push();
      if (b.section && !b.heading) text = `### ${b.section} (cont.)\n${text}`;
    }
    cur += (cur ? (b.section && b.section === curSection ? '\n' : '\n\n') : '') + text;
    curSection = b.section;
  }
  push();
  return messages;
}

/** "👥 @brett ×3 · @sam ×1 · 2 unassigned": everyone on the hook, at the top of the first message. */
export function assignmentLine(feedback, team = []) {
  const counts = new Map();
  let none = 0;
  for (const f of feedback) {
    if (f.assignee) counts.set(f.assignee, (counts.get(f.assignee) || 0) + 1);
    else none++;
  }
  if (!counts.size) return '';
  const parts = [...counts].sort((a, b) => b[1] - a[1]).map(([name, n]) => `${mention(team, name)} ×${n}`);
  if (none) parts.push(`${none} unassigned`);
  return `👥 ${parts.join(' · ')}`;
}

/**
 * Key frames to show next to the note: those referenced by feedback (priority order), then notes, deduped, at most
 * maxFrames, in time order. Returns [{name, t, caption}].
 */
export function keyFrames(review, frames, { maxFrames = 12 } = {}) {
  const byName = new Map(frames.map((f) => [f.name, f]));
  const picked = new Map();
  for (const item of [...review.feedback, ...review.notes]) {
    if (picked.size >= maxFrames) break;
    if (!item.frame || picked.has(item.frame) || !byName.has(item.frame)) continue;
    const t = byName.get(item.frame).t;
    picked.set(item.frame, { name: item.frame, t, caption: clip(`${fmtTime(t)} · ${item.title || item.text || ''}`, 140) });
  }
  return [...picked.values()].sort((a, b) => a.t - b.t);
}
