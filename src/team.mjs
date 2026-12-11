// The team roster: who works on what, so Claude can assign each feedback item and the Discord note can @ them.
// Each member: {discord: username, id?: Discord user ID, jira?: Jira name or email, about: what they work on}.

const SNOWFLAKE = /^\d{17,20}$/;

/** Clean a roster from the settings page or config: trims, drops blanks and duplicates, strips a leading @. */
export function normalizeTeam(list) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object') continue;
    const discord = String(m.discord || '').trim().replace(/^@+/, '').replace(/\s+/g, '').slice(0, 40);
    if (!discord || seen.has(discord.toLowerCase())) continue;
    seen.add(discord.toLowerCase());
    const id = String(m.id || '').trim();
    const jira = String(m.jira || '').trim().slice(0, 120);
    out.push({ discord, ...(SNOWFLAKE.test(id) ? { id } : {}), ...(jira ? { jira } : {}), about: String(m.about || '').trim().slice(0, 1500) });
    if (out.length >= 50) break;
  }
  return out;
}

/** Find a member by username, ignoring case and a leading @. */
export function findMember(team, name) {
  const key = String(name || '').trim().replace(/^@+/, '').toLowerCase();
  return key ? team.find((m) => m.discord.toLowerCase() === key) || null : null;
}

/**
 * How to @ someone in a pasted message. A user ID always pings (<@id>); a bare @username is turned into a mention
 * by the Discord app when it can find that member.
 */
export function mention(team, name) {
  const m = findMember(team, name);
  if (m?.id) return `<@${m.id}>`;
  return `@${m ? m.discord : String(name).replace(/^@+/, '')}`;
}
