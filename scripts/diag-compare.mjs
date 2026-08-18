// Per-delegate: channel histogram + tool-call inventory + final sequence.
const API = 'http://127.0.0.1:4310';
const H = { Authorization: 'Bearer dev-operator-token' };
const RUN = 'run_2b6f29c930d44095bbcdb46b4cf34014';
const DELEGATES = {
  China: 'del_13d01da22282d1652312600f_0001',
  Germany: 'del_13d01da22282d1652312600f_0002',
  Nigeria: 'del_13d01da22282d1652312600f_0003',
};

async function get(p) {
  const r = await fetch(`${API}${p}`, { headers: H });
  if (!r.ok) throw new Error(`${p} -> ${r.status}`);
  return r.json();
}

const ids = Object.values(DELEGATES).join(',');
const feed = (await get(`/api/v1/runs/${RUN}/preparation/feed?delegateIds=${ids}&after=0&limit=2000`)).items;

// Tool invocations per delegate with token counts.
const inv = await get(`/api/v1/runs/${RUN}/invocations`);
console.log('invocation count:', Array.isArray(inv) ? inv.length : '?', '| keys:', Array.isArray(inv) && inv[0] ? Object.keys(inv[0]).join(',') : '?');

const TOOL_RE = /^(web_search|write_conference_notes|write_research_bank|write_notebook|read_source|end_preparation|continue_progress|refine_position_paper|draft_position_paper|position_paper|revise)[:_ ]/;

for (const [country, id] of Object.entries(DELEGATES)) {
  const mine = feed.filter((i) => i.delegateId === id);
  const channels = {};
  const tools = {};
  for (const i of mine) {
    channels[i.channel] = (channels[i.channel] ?? 0) + 1;
    const c = (i.content ?? '').trim();
    const m = c.match(TOOL_RE);
    if (m) tools[m[1]] = (tools[m[1]] ?? 0) + 1;
  }
  console.log(`\n== ${country}: ${mine.length} feed events ==`);
  console.log('  channels:', JSON.stringify(channels));
  console.log('  tool-ish actions:', JSON.stringify(tools));
  // Last 6 scheduler prompts (the model's self-directed plan lines).
  const prompts = mine.filter((i) => i.channel === 'scheduler').slice(-6);
  console.log('  last scheduler prompts:');
  for (const p of prompts) console.log('    >', (p.content ?? '').slice(0, 110).replace(/\n/g, ' '));
}
