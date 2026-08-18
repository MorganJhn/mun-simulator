// Compare delegate preparation: status, token usage, actions, documents.
const API = 'http://127.0.0.1:4310';
const H = { Authorization: 'Bearer dev-operator-token' };
const RUN = 'run_2b6f29c930d44095bbcdb46b4cf34014';

async function get(p) {
  const r = await fetch(`${API}${p}`, { headers: H });
  if (!r.ok) throw new Error(`${p} -> ${r.status}`);
  return r.json();
}

const prep = await get(`/api/v1/runs/${RUN}/preparation`);
console.log('== PREPARATION SUMMARY ==');
for (const d of prep.delegates ?? []) {
  console.log(JSON.stringify({ id: d.delegateId, country: d.country, status: d.status, tokensUsed: d.generatedTokensUsed, tokenBudget: d.generatedTokenBudget, failureCount: d.failureCount, currentTask: d.currentTask, continuations: d.continuations, sourceReads: d.sourceReads }, null, 1));
}
console.log('\n== DELEGATE IDS ==');
for (const d of prep.delegates ?? []) console.log(d.country, d.delegateId);
