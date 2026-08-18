// China's last events verbatim + token usage per invocation.
const API = 'http://127.0.0.1:4310';
const H = { Authorization: 'Bearer dev-operator-token' };
const RUN = 'run_2b6f29c930d44095bbcdb46b4cf34014';
const CHINA = 'del_13d01da22282d1652312600f_0001';

async function get(p) {
  const r = await fetch(`${API}${p}`, { headers: H });
  if (!r.ok) throw new Error(`${p} -> ${r.status}`);
  return r.json();
}

const feed = (await get(`/api/v1/runs/${RUN}/preparation/feed?delegateIds=${CHINA}&after=0&limit=500`)).items;
console.log('== China last 18 events ==');
for (const i of feed.slice(-18)) {
  const c = (i.content ?? '').replace(/\n+/g, ' ').slice(0, 150);
  console.log(`[${i.channel}/${i.status}] ${c}`);
}

const inv = await get(`/api/v1/runs/${RUN}/invocations`);
const mine = inv.filter((i) => i.delegate_id === CHINA);
console.log(`\n== China invocations: ${mine.length} ==`);
const tok = mine.map((i) => {
  try { const p = JSON.parse(i.payload_json); return { reason: i.reason, status: i.status, usage: p?.usage ?? p?.response?.usage ?? null }; } catch { return { reason: i.reason, status: i.status, usage: null }; }
});
const withTokens = tok.filter((t) => t.usage && (t.usage.total_tokens ?? t.usage.totalTokens));
console.log('with token usage:', withTokens.length, 'of', tok.length);
if (withTokens.length) {
  const sum = withTokens.reduce((a, t) => a + (t.usage.total_tokens ?? t.usage.totalTokens), 0);
  console.log('sum total_tokens:', sum);
  console.log('sample usage:', JSON.stringify(withTokens[0].usage));
}
const byReason = {};
for (const t of tok) byReason[t.reason] = (byReason[t.reason] ?? 0) + 1;
console.log('by reason:', JSON.stringify(byReason));
