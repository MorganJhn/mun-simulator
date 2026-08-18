// Action sequence per delegate from the preparation feed + invocation token counts.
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
const feed = await get(`/api/v1/runs/${RUN}/preparation/feed?delegateIds=${ids}&after=0&limit=500`);
console.log('feed items:', feed.length ?? feed.items?.length ?? '?');
const items = Array.isArray(feed) ? feed : (feed.items ?? []);
// Summarize per delegate: type counts + the tail sequence.
for (const [country, id] of Object.entries(DELEGATES)) {
  const mine = items.filter((i) => (i.delegateId ?? i.actorId) === id);
  const byType = {};
  for (const i of mine) { const t = i.type ?? i.kind ?? '?'; byType[t] = (byType[t] ?? 0) + 1; }
  console.log(`\n== ${country}: ${mine.length} events ==`);
  console.log('  types:', JSON.stringify(byType));
  const tail = mine.slice(-8).map((i) => `${i.type ?? i.kind}: ${(i.summary ?? i.content ?? i.tool ?? '').toString().slice(0, 60)}`).join('\n    ');
  console.log('  tail:\n    ' + tail);
}
