// Per-delegate: documents (position paper), research bank / notebook codepoints, activity feed.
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

// Debug data: research bank + notebook codepoints per delegate.
for (const [country, id] of Object.entries(DELEGATES)) {
  const dbg = await get(`/api/v1/runs/${RUN}/delegates/${id}/debug`);
  const research = dbg?.data?.research;
  const notebook = dbg?.data?.notebook;
  console.log(`== ${country} ==`);
  console.log(`  research bank: ${research?.codePoints ?? '?'} cp (limit ${research?.budget ?? '?'}), revision ${research?.revision ?? '?'}`);
  console.log(`  notebook: ${notebook?.codePoints ?? '?'} cp (limit ${notebook?.budget ?? '?'}), revision ${notebook?.revision ?? '?'}`);
}

// Documents: position paper per delegate.
const docs = await get(`/api/v2/runs/${RUN}/documents`);
const papers = (docs.documents ?? docs ?? []).filter((d) => d.documentType === 'position_paper');
console.log('\n== POSITION PAPERS ==');
for (const p of papers) {
  const who = Object.entries(DELEGATES).find(([, id]) => p.delegateId === id)?.[0] ?? p.delegateId;
  console.log(`  ${who}: ${p.name} rev ${p.currentRevision} status ${p.status} chars ${p.characterCount ?? '?'}`);
}
