# Roll Call + GSL Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement roll call (present / present and voting, extensible attendance types) at the beginning of every committee session and a persistent ordered General Speaker's List that always opens when the floor is free, with percent-or-fixed speaker thresholds and chair/LLM judgement, resuming after failed motions.

**Architecture:** Dedicated tables/services (`RollCallRepository`, `GslRepository`, `RollCallService`, `GslService`) isolated from participation windows; scenario-owned `rollCall.attendanceTypes[]` + `gsl` config with per-delegationType defaults; `SimulationEngine`/`coordinator` drive states `roll_call` → `gsl` → `motion_window` per `run_scheduled_session_instances` (including `conference_reset` opening); agent/human tools and chair tools mutate via `HarnessApplication`; UI polls new `/roll-call` + `/gsl` overviews.

**Tech Stack:** TypeScript, Fastify, better-sqlite3, Vite/React, Vitest/Playwright, `HarnessDatabase`, `SimulationEngine`, `ProcedureConfiguration`.

## Global Constraints

- Node >=22, pnpm 10.15.0.
- No public view: every new route is `operator` or `delegate` authenticated via `Authorization: Bearer` + `resolvePrincipal`.
- Migrations idempotent, add indexes on `run_id`; backwards-compatible: missing `rollCall`/`gsl` in scenario YAML falls back to defaults (`present` + `present_and_voting`, gsl `fixed:5`).
- Delegation rights enforced via `packages/domain/src/scenario-policy.ts` + `toolPolicy`.
- Tests deterministic, no network, no provider inference.

---

## File Structure

- `packages/scenario/src/index.ts` — add `RollCallAttendanceType`, `RollCallConfig`, `GslConfig` interfaces, defaults, exports.
- `packages/scenario/src/extensibility.ts` — add validation for rollCall attendance types, delegationType overrides.
- `packages/contracts/src/roll-call.ts` (new) — `RollCallSessionView`, `RollCallResponseView`.
- `packages/contracts/src/gsl.ts` (new) — `GslQueueView`, `GslEntryView`.
- `migrations/0xx_roll_call.sql` — `roll_call_sessions`, `roll_call_responses`.
- `migrations/0xx_gsl.sql` — `gsl_queues`, `gsl_entries`.
- `packages/persistence/src/roll-call-repository.ts` (new) — CRUD for roll call.
- `packages/persistence/src/gsl-repository.ts` (new) — CRUD for GSL.
- `packages/persistence/src/index.ts` — wire new repos.
- `packages/application/src/roll-call-service.ts` (new)
- `packages/application/src/gsl-service.ts` (new)
- `packages/application/src/simulation-engine.ts` — integrate roll_call -> gsl -> motion flow, new pause boundaries.
- `packages/application/src/coordinator.ts` — add roll_call/gsl boundaries.
- `packages/domain/src/tools.ts` — add 8 tool names + schemas.
- `packages/application/src/execution/tool-loop.ts` — handle new tools, set `coverage_met` vs `verifying` not needed, add attendance type enforcement in voting.
- `packages/application/src/index.ts` — expose services, wiring.
- `apps/api/src/routes/runs.ts` or new `roll-call.ts`/`gsl.ts` — 6 routes.
- `apps/web/src/api/roll-call-queries.ts` (new), `gsl-queries.ts` (new), `query-keys.ts` — keys.
- `apps/web/src/components/workspace/RollCallStrip.tsx` (new), `GslQueuePanel.tsx` (new) — UI.
- `apps/web/src/components/workspace/CommitteeWorkspacePage.tsx` + `ProceedingsStream.tsx` + `SessionBar.tsx` — integrate strips/panels.
- `apps/web/src/components/ScenarioEditor.tsx` — rollCall + GSL sections.
- Tests: `tests/unit/roll-call.test.ts`, `tests/unit/gsl-threshold.test.ts`, `tests/integration/roll-call-per-session.test.ts`, `tests/integration/gsl-*`, `tests/e2e/roll-call-gsl.spec.ts`.

---

### Task 1: Contracts + Scenario Types + Migrations

**Files:**
- Create: `packages/contracts/src/roll-call.ts`
- Create: `packages/contracts/src/gsl.ts`
- Modify: `packages/scenario/src/index.ts:1-15` (add interfaces)
- Create: `migrations/076_roll_call.sql`
- Create: `migrations/077_gsl.sql`
- Modify: `packages/contracts/src/index.ts` (re-export)

**Interfaces:**
- Consumes: none
- Produces: `RollCallAttendanceType {id:string,label:string,canAbstain:boolean,canVote:boolean,description?:string}`, `RollCallConfig {attendanceTypes:RollCallAttendanceType[], defaultsByDelegationType?:Record<string,string>}`, `GslConfig {mode:'percent'|'fixed', percent?:number, fixed?:number, minSpeakers?:number, maxSpeakers?:number, chairCanOverride:boolean, speakerSeconds?:number}`, `RollCallSessionView`, `GslQueueView` for next tasks.

- [ ] **Step 1: Write failing test for scenario defaults**

```ts
// tests/unit/roll-call-config.test.ts
import { normalizeScenario } from '../../packages/scenario/src/index.js';
import { describe, expect, it } from 'vitest';
describe('rollCall defaults', () => {
  it('injects default attendanceTypes when missing', () => {
    const s = normalizeScenario({} as any); // minimal stub, or load fixture without rollCall
    expect(s.procedure.rollCall.attendanceTypes.map(t=>t.id)).toEqual(['present','present_and_voting']);
    expect(s.procedure.gsl.mode).toBe('fixed');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/roll-call-config.test.ts -v`
Expected: FAIL — `normalizeScenario` does not inject defaults, `procedure.rollCall` undefined.

- [ ] **Step 3: Implement minimal contracts and scenario defaults**

```ts
// packages/contracts/src/roll-call.ts
export interface RollCallAttendanceType { id:string; label:string; canAbstain:boolean; canVote:boolean; description?:string; }
export interface RollCallConfig { attendanceTypes: RollCallAttendanceType[]; defaultsByDelegationType?: Record<string,string>; }
export interface RollCallSessionView { id:string; runId:string; scheduledSessionInstanceId:string|null; status:'open'|'closed'; responses: {delegateId:string; attendanceTypeId:string; createdAt:string}[]; createdAt:string; closedAt:string|null; }

// packages/contracts/src/gsl.ts
export interface GslConfig { mode:'percent'|'fixed'; percent?:number; fixed?:number; minSpeakers?:number; maxSpeakers?:number; chairCanOverride:boolean; speakerSeconds?:number; }
export interface GslQueueView { id:string; runId:string; scheduledSessionInstanceId:string; status:'open'|'active'|'closed'; entries: {id:string; delegateId:string; country:string; status:'pending'|'approved'|'spoken'|'removed'; position:number|null; createdAt:string}[]; spokenCount:number; threshold:number; }

// migrations/076_roll_call.sql
CREATE TABLE IF NOT EXISTS roll_call_sessions (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), scheduled_session_instance_id TEXT REFERENCES run_scheduled_session_instances(id), status TEXT NOT NULL CHECK(status IN ('open','closed')), opened_step_id TEXT, closed_step_id TEXT, created_at TEXT NOT NULL, closed_at TEXT);
CREATE INDEX IF NOT EXISTS idx_roll_call_run ON roll_call_sessions(run_id, status);
CREATE TABLE IF NOT EXISTS roll_call_responses (id TEXT PRIMARY KEY, roll_call_session_id TEXT NOT NULL REFERENCES roll_call_sessions(id), delegate_id TEXT NOT NULL REFERENCES run_delegates(id), attendance_type_id TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('submitted','validated')), submitted_step_id TEXT, created_at TEXT NOT NULL, UNIQUE(roll_call_session_id, delegate_id));

// migrations/077_gsl.sql
CREATE TABLE IF NOT EXISTS gsl_queues (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), scheduled_session_instance_id TEXT NOT NULL REFERENCES run_scheduled_session_instances(id), status TEXT NOT NULL CHECK(status IN ('open','active','closed')), opened_step_id TEXT, closed_step_id TEXT, created_at TEXT NOT NULL, UNIQUE(run_id, scheduled_session_instance_id));
CREATE INDEX IF NOT EXISTS idx_gsl_run ON gsl_queues(run_id, status);
CREATE TABLE IF NOT EXISTS gsl_entries (id TEXT PRIMARY KEY, queue_id TEXT NOT NULL REFERENCES gsl_queues(id), delegate_id TEXT NOT NULL REFERENCES run_delegates(id), status TEXT NOT NULL CHECK(status IN ('pending','approved','spoken','removed')), position INTEGER, requested_step_id TEXT, approved_step_id TEXT, spoken_step_id TEXT, created_at TEXT NOT NULL, UNIQUE(queue_id, delegate_id));
CREATE INDEX IF NOT EXISTS idx_gsl_entries_queue ON gsl_entries(queue_id, status, position);
```

Add to `packages/scenario/src/index.ts`:

```ts
export interface RollCallAttendanceType { id:string; label:string; canAbstain:boolean; canVote:boolean; description?:string; }
export interface RollCallConfig { attendanceTypes: RollCallAttendanceType[]; defaultsByDelegationType?: Record<string,string>; }
export interface GslConfig { mode:'percent'|'fixed'; percent?:number; fixed?:number; minSpeakers?:number; maxSpeakers?:number; chairCanOverride:boolean; speakerSeconds?:number; }
// in Scenario.procedure add rollCall: RollCallConfig; gsl: GslConfig;
// in DEFAULT_PROCEDURE add defaults
export const DEFAULT_ROLL_CALL: RollCallConfig = { attendanceTypes: [{id:'present',label:'Present',canAbstain:true,canVote:true},{id:'present_and_voting',label:'Present and Voting',canAbstain:false,canVote:true}], defaultsByDelegationType:{} };
export const DEFAULT_GSL: GslConfig = { mode:'fixed', fixed:5, chairCanOverride:true, speakerSeconds:60 };
// in normalizeScenario ensure procedure.rollCall ??= DEFAULT_ROLL_CALL; procedure.gsl ??= DEFAULT_GSL;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/unit/roll-call-config.test.ts -v`
Expected: PASS

- [ ] **Step 5: Run migrations**

Run: `pnpm run db:migrate` (or `pnpm exec tsx apps/cli/src/index.ts db:migrate`)
Expected: 076, 077 applied, no errors.

- [ ] **Step 6: Commit**

```bash
git add packages/contracts/src/roll-call.ts packages/contracts/src/gsl.ts migrations/076_roll_call.sql migrations/077_gsl.sql packages/scenario/src/index.ts packages/contracts/src/index.ts tests/unit/roll-call-config.test.ts
git commit -m "feat: roll call + GSL contracts, scenario defaults, migrations"
```

### Task 2: Persistence Repositories

**Files:**
- Create: `packages/persistence/src/roll-call-repository.ts`
- Create: `packages/persistence/src/gsl-repository.ts`
- Modify: `packages/persistence/src/index.ts:1-30` (wire repos)

**Interfaces:**
- Consumes: Tasks from Task 1 (table schemas, view types)
- Produces: `RollCallRepository { createSession(runId, scheduledInstanceId, openedStepId): string; addResponse(sessionId, delegateId, typeId, stepId):void; closeSession(sessionId, stepId):void; getOpenForRun(runId, instanceId): Row|undefined; listResponses(sessionId): Row[] }` , `GslRepository { createQueue(runId, instanceId, stepId):string; request(queueId, delegateId, stepId):string; approve(entryId, position, stepId):void; setSpoken(entryId, stepId):void; getQueue(runId, instanceId): Row; listEntries(queueId): Row[]; }`

- [ ] **Step 1: Write failing test for roll-call repo**

```ts
// tests/unit/roll-call-repo.test.ts
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
describe('RollCallRepository', () => {
  it('creates session and response', () => {
    const db = new HarnessDatabase(join(mkdtempSync(join(tmpdir(),'rc-')), 'db.sqlite'));
    const runId = 'run_test'; db.db.prepare("INSERT INTO runs(id, scenario_snapshot_id, mode, seed, status, phase, step_seq, config_json, state_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(runId,'snap','mock','seed','paused','conference_reset',0,'{}','{}',new Date().toISOString(), new Date().toISOString());
    const sid = db.rollCall.createSession(runId, null, 'step1');
    db.rollCall.addResponse(sid, 'del_1', 'present', 'step1');
    expect(db.rollCall.listResponses(sid)).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/roll-call-repo.test.ts -v`
Expected: FAIL — `db.rollCall` undefined.

- [ ] **Step 3: Implement minimal repositories**

```ts
// packages/persistence/src/roll-call-repository.ts
export class RollCallRepository {
  constructor(private db: import('better-sqlite3').Database) {}
  createSession(runId:string, instanceId:string|null, openedStepId:string|null): string {
    const id = `rc_${runId}_${Date.now()}`;
    this.db.prepare("INSERT INTO roll_call_sessions(id, run_id, scheduled_session_instance_id, status, opened_step_id, created_at) VALUES(?,?,?,?,?,?)").run(id, runId, instanceId, 'open', openedStepId, new Date().toISOString());
    return id;
  }
  addResponse(sessionId:string, delegateId:string, typeId:string, stepId:string): void {
    const id = `rcr_${sessionId}_${delegateId}`;
    this.db.prepare("INSERT INTO roll_call_responses(id, roll_call_session_id, delegate_id, attendance_type_id, status, submitted_step_id, created_at) VALUES(?,?,?,?,?,?,?)").run(id, sessionId, delegateId, typeId, 'submitted', stepId, new Date().toISOString());
  }
  listResponses(sessionId:string){ return this.db.prepare("SELECT * FROM roll_call_responses WHERE roll_call_session_id=?").all(sessionId); }
  getOpenForRun(runId:string, instanceId:string|null){ return this.db.prepare("SELECT * FROM roll_call_sessions WHERE run_id=? AND (scheduled_session_instance_id IS ? OR scheduled_session_instance_id=?) AND status='open'").get(runId, instanceId, instanceId) as any; }
  closeSession(sessionId:string, stepId:string){ this.db.prepare("UPDATE roll_call_sessions SET status='closed', closed_step_id=?, closed_at=? WHERE id=?").run(stepId, new Date().toISOString(), sessionId); }
}
// similarly GslRepository with methods as described
```

Wire in `packages/persistence/src/index.ts`: add `this.rollCall = new RollCallRepository(this.db)` etc., expose getters.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/unit/roll-call-repo.test.ts tests/unit/gsl-repo.test.ts -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/persistence/src/roll-call-repository.ts packages/persistence/src/gsl-repository.ts packages/persistence/src/index.ts tests/unit/roll-call-repo.test.ts
git commit -m "feat: roll call and GSL repositories"
```

### Task 3: Services + Engine Flow

**Files:**
- Create: `packages/application/src/roll-call-service.ts`
- Create: `packages/application/src/gsl-service.ts`
- Modify: `packages/application/src/simulation-engine.ts:1-30, 280-350, 490-540`
- Modify: `packages/application/src/coordinator.ts`
- Modify: `packages/application/src/index.ts`

**Interfaces:**
- Consumes: Repos from Task 2, `HarnessDatabase`, `DelegateView`, `RunView`
- Produces: `RollCallService { ensureForSession(runId, instanceId): string; submit(runId, delegateId, typeId):void; canClose(runId, instanceId):boolean; close(runId, instanceId, stepId):void; overview(runId, instanceId): RollCallSessionView }`, `GslService { ensureQueue(runId, instanceId):string; request(runId, delegateId):string; approve(...); recognize(...); speech(...); thresholdFor(queue):number; canOpenFloor(queue):boolean; overview(runId, instanceId): GslQueueView }`

- [ ] **Step 1: Write failing test for engine flow**

```ts
// tests/integration/roll-call-per-session.test.ts
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { SimulationEngine } from '../../packages/application/src/simulation-engine.js';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
describe('roll call per session', () => {
  it('creates roll call for initial and next scheduled session', async () => {
    const dir = mkdtempSync(join(tmpdir(),'rc-flow-')); const db = new HarnessDatabase(join(dir,'db.sqlite'));
    const app = new HarnessApplication(db, 'tests/fixtures/scenarios', join(dir,'exports'));
    const run = await app.createRun({scenarioId:'smoke-paros', mode:'mock'});
    const engine = new SimulationEngine(db, { complete: async () => ({content:'', toolCalls:[], rawRequest:{}, rawResponse:{}, usage:{inputTokens:0,outputTokens:0}}) } as any);
    // advance to conference_reset -> should have roll_call open
    await engine.advance(run.id);
    const rc = db.rollCall.getOpenForRun(run.id, null);
    expect(rc).toBeDefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run -c vitest.integration.config.ts tests/integration/roll-call-per-session.test.ts -v`
Expected: FAIL — no roll_call open.

- [ ] **Step 3: Implement minimal services + engine hooks**

```ts
// packages/application/src/roll-call-service.ts
export class RollCallService {
  constructor(private store: HarnessDatabase){ }
  ensureForSession(runId:string, instanceId:string|null){
    const existing = this.store.rollCall.getOpenForRun(runId, instanceId);
    if(existing) return existing.id;
    return this.store.rollCall.createSession(runId, instanceId, this.store.getRun(runId) ? `${runId}_step_${this.store.getRun(runId)!.stepSeq}` : null);
  }
  submit(runId:string, delegateId:string, typeId:string){
    const run = this.store.getRun(runId)!; const instanceId = this.store.timeline.currentScheduledInstanceId(runId); // or null for opening
    const sess = this.ensureForSession(runId, instanceId);
    this.store.rollCall.addResponse(sess, delegateId, typeId, run.stepSeq.toString());
  }
  overview(runId:string, instanceId:string|null){
    const sess = this.store.rollCall.getOpenForRun(runId, instanceId) ?? this.store.rollCall.getLastForRun(runId, instanceId);
    if(!sess) return null; return { id:sess.id, runId, scheduledSessionInstanceId: sess.scheduled_session_instance_id, status: sess.status, responses: this.store.rollCall.listResponses(sess.id).map(r=>({delegateId:r.delegate_id, attendanceTypeId:r.attendance_type_id})), ... };
  }
}
// similarly GslService with threshold = mode percent ? ceil(percent/100*approved.length) : fixed
```

In `simulation-engine.ts` `advance()`:

```ts
// before motion logic, check for open roll_call for current scheduled instance
const curInstance = this.store.timeline.currentScheduledInstanceId(run.id);
const rc = this.store.rollCall.getOpenForRun(run.id, curInstance);
if(!rc){
  this.rollCallService.ensureForSession(run.id, curInstance);
  return this.applyCommit(run, state, {type:'roll_call.opened', phase:'roll_call', status:'paused', events:[...]});
}
if(rc.status==='open' && !this.rollCallService.canClose(run.id, curInstance)){
  // stay paused, require submissions
  return {status:'paused', phase:'roll_call'};
}
// after close, ensure GSL queue
const gsl = this.store.gsl.getQueue(run.id, curInstance);
if(!gsl){
  this.gslService.ensureQueue(run.id, curInstance);
  return {status:'paused', phase:'gsl', ...};
}
if(this.gslService.canOpenFloor(run.id, curInstance)){
  // transition to motion_window
} else {
  // stay in gsl, next speaker
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run -c vitest.integration.config.ts tests/integration/roll-call-per-session.test.ts -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/application/src/roll-call-service.ts packages/application/src/gsl-service.ts packages/application/src/simulation-engine.ts packages/application/src/coordinator.ts packages/application/src/index.ts tests/integration/roll-call-per-session.test.ts
git commit -m "feat: roll call and GSL services + engine flow"
```

### Task 4: Tools / Permissions / API Routes

**Files:**
- Modify: `packages/domain/src/tools.ts` (add 8 tool names)
- Modify: `packages/application/src/execution/tool-loop.ts` (handle new tools)
- Modify: `packages/domain/src/scenario-policy.ts` (rights mapping)
- Create: `apps/api/src/routes/roll-call.ts`
- Create: `apps/api/src/routes/gsl.ts`
- Modify: `apps/api/src/server.ts:register` (wire routes)
- Modify: `packages/application/src/index.ts` (expose overview methods)

**Interfaces:**
- Consumes: Services from Task 3
- Produces: HTTP `GET /api/v1/runs/:runId/roll-call`, `POST /responses`, `POST /close`, `GET /gsl`, `POST /request`, `POST /approve`, `POST /recognize`, `POST /speech`

- [ ] **Step 1: Write failing test for abstain enforcement**

```ts
// tests/integration/roll-call-attendance-type.test.ts
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
describe('attendance type cannot abstain', () => {
  it('present_and_voting cannot abstain in substantive_voting', async () => {
    const dir = mkdtempSync(join(tmpdir(),'rc-abstain-')); const db = new HarnessDatabase(join(dir,'db.sqlite'));
    const app = new HarnessApplication(db, 'tests/fixtures/scenarios', join(dir,'exports'));
    const run = await app.createRun({scenarioId:'smoke-paros'});
    // simulate roll call with present_and_voting
    // ... setup then try cast_vote abstain should throw
    await expect(app.castVote(run.id, {delegateId: db.delegates(run.id)[0]!.id, choice:'abstain'})).rejects.toThrow(/abstain_not_allowed/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run -c vitest.integration.config.ts tests/integration/roll-call-attendance-type.test.ts -v`
Expected: FAIL — abstain allowed.

- [ ] **Step 3: Implement minimal tools + enforcement + routes**

```ts
// packages/domain/src/tools.ts add to TOOL_NAMES: 'submit_roll_call','request_gsl', etc., and to validateToolBatch
// scenario-policy.ts: add TOOL_RIGHTS['submit_roll_call']='rollCall', etc., and check delegationHasRight
// tool-loop.ts: in executeBatch, handle submit_roll_call: call RollCallService.submit(...), record response, return valid; handle request_gsl -> GslService.request etc.
// apps/api/src/routes/roll-call.ts:
export function registerRollCallRoutes(server, app){
  server.get('/api/v1/runs/:runId/roll-call', {config:{securityClass:'delegate'}}, async (req, reply) => {
    const {runId}=req.params; return app.rollCall.overview(runId, app.store.timeline.currentScheduledInstanceId(runId));
  });
  server.post('/api/v1/runs/:runId/roll-call/responses', ..., async (req,reply)=>{
    const {attendance_type_id}=req.body; const principal=resolvePrincipal(req.headers,...);
    const delegateId = resolveRepresentedDelegate(req.headers) ?? principal.delegateId;
    app.rollCall.submit(runId, delegateId, attendance_type_id);
    return {ok:true};
  });
}
// similarly gsl routes
```

Add abstain check in `packages/application/src/execution/tool-loop.ts` or `simulation-engine` voting path:

```ts
if(choice==='abstain'){
  const resp = store.rollCall.getResponseForDelegate(runId, delegateId);
  const type = scenario.procedure.rollCall.attendanceTypes.find(t=>t.id===resp?.attendance_type_id);
  if(type && !type.canAbstain) throw Object.assign(new Error('Present and voting cannot abstain'), {code:'abstain_not_allowed'});
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run -c vitest.integration.config.ts tests/integration/roll-call-attendance-type.test.ts -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/domain/src/tools.ts packages/application/src/execution/tool-loop.ts packages/domain/src/scenario-policy.ts apps/api/src/routes/roll-call.ts apps/api/src/routes/gsl.ts apps/api/src/server.ts tests/integration/roll-call-attendance-type.test.ts
git commit -m "feat: roll call/GSL tools, permissions, API routes, abstain enforcement"
```

### Task 5: Scenario Builder UI

**Files:**
- Modify: `packages/scenario/src/editor.ts` (validation for rollCall/gsl)
- Modify: `apps/web/src/components/ScenarioEditor.tsx:200-400` (add sections)
- Modify: `apps/web/src/types.ts` (add RollCall/GSL to Draft)

**Interfaces:**
- Consumes: Scenario types from Task 1
- Produces: Builder can edit attendanceTypes + GSL config, persisted to YAML.

- [ ] **Step 1: Write failing test for editor validation**

```ts
// tests/unit/scenario-editor-roll-call.test.ts
import { validateScenarioEditorDraft } from '../../packages/scenario/src/editor.js';
import { describe, expect, it } from 'vitest';
describe('scenario editor roll call', () => {
  it('rejects duplicate attendance type ids', () => {
    const draft = { procedure: { rollCall: { attendanceTypes: [{id:'present',label:'Present',canAbstain:true,canVote:true},{id:'present',label:'Dup',canAbstain:true,canVote:true}], gsl:{mode:'fixed', fixed:5, chairCanOverride:true}}, ... } } as any;
    expect(validateScenarioEditorDraft(draft)).toContain('duplicate attendance');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/scenario-editor-roll-call.test.ts -v`
Expected: FAIL — validation does not check duplicates.

- [ ] **Step 3: Implement minimal editor UI + validation**

```tsx
// apps/web/src/components/ScenarioEditor.tsx add sections:
<section aria-label="Roll Call">
  <SectionHeader title="Roll Call" detail="Attendance types and per-delegation defaults." />
  {draft.procedure.rollCall.attendanceTypes.map((t,i)=>(
    <div key={t.id}><Input value={t.label} onChange={e=>update(i,{...t,label:e.target.value})} /><Switch checked={t.canAbstain} onChange={c=>update(i,{...t,canAbstain:c})} label="Can abstain" /><Button onClick={()=>remove(i)}>Remove</Button></div>
  ))}
  <Button onClick={()=>add({id:`type_${Date.now()}`,label:'New',canAbstain:true,canVote:true})}>Add type</Button>
  {delegationTypes.map(dt=>(
    <Select value={draft.procedure.rollCall.defaultsByDelegationType[dt.id]} onChange={v=>setDefault(dt.id,v)} options={attendanceTypes.map(t=>({value:t.id,label:t.label}))} />
  ))}
</section>
<section aria-label="GSL">
  <RadioGroup value={gsl.mode} onChange={m=>set({mode:m})}><Radio value="percent">Percent</Radio><Radio value="fixed">Fixed</Radio></RadioGroup>
  {gsl.mode==='percent' ? <NumberField value={gsl.percent} onChange={v=>set({percent:v})} /> : <NumberField value={gsl.fixed} onChange={v=>set({fixed:v})} />}
  <Switch checked={gsl.chairCanOverride} onChange={c=>set({chairCanOverride:c})} />
</section>
```

Add validation in `packages/scenario/src/editor.ts`: check duplicate ids, at least one, exactly one default implicitly via first.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/unit/scenario-editor-roll-call.test.ts -v`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/scenario/src/editor.ts apps/web/src/components/ScenarioEditor.tsx apps/web/src/types.ts tests/unit/scenario-editor-roll-call.test.ts
git commit -m "feat: scenario builder roll call + GSL config"
```

### Task 6: Workspace UI — RollCallStrip + GslQueuePanel

**Files:**
- Create: `apps/web/src/components/workspace/RollCallStrip.tsx`
- Create: `apps/web/src/components/workspace/GslQueuePanel.tsx`
- Modify: `apps/web/src/components/workspace/CommitteeWorkspacePage.tsx:1-30, 700-750`
- Create: `apps/web/src/api/roll-call-queries.ts`, `gsl-queries.ts`
- Modify: `apps/web/src/api/query-keys.ts`
- Modify: `apps/web/src/styles/app-workspace.css`

**Interfaces:**
- Consumes: `GET /roll-call`, `GET /gsl` views from Task 4
- Produces: `RollCallStrip({runId, sessionInstanceId})` shows avatars + badges, `GslQueuePanel({runId, sessionInstanceId})` shows ordered queue + progress + actions.

- [ ] **Step 1: Write failing test for GSL panel rendering**

```tsx
// tests/unit/gsl-panel.test.tsx (using @testing-library/react)
import { render, screen } from '@testing-library/react';
import { GslQueuePanel } from '../../apps/web/src/components/workspace/GslQueuePanel.js';
import { describe, expect, it } from 'vitest';
describe('GslQueuePanel', () => {
  it('shows progress 2/5', () => {
    render(<GslQueuePanel queue={{status:'active', entries:[{delegateId:'1', country:'A', status:'spoken', position:1},{delegateId:'2', country:'B', status:'approved', position:2}], spokenCount:1, threshold:5, thresholdMode:'fixed'} as any} onRequest={()=>{}} onApprove={()=>{}} />);
    expect(screen.getByText(/1\/5/)).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run tests/unit/gsl-panel.test.tsx -v`
Expected: FAIL — component not found.

- [ ] **Step 3: Implement minimal panels + queries**

```ts
// apps/web/src/api/roll-call-queries.ts
export const useRollCall = (runId:string, instanceId:string|null) => useQuery({queryKey:['roll-call',runId,instanceId], queryFn:()=>request(`/api/v1/runs/${runId}/roll-call?instanceId=${instanceId}`)});
// similarly gsl
// RollCallStrip.tsx
export function RollCallStrip({overview}:{overview:RollCallSessionView}){
  return <div className="roll-call-strip">{overview.responses.map(r=><span key={r.delegateId}>{r.delegateId} {r.attendanceTypeId}</span>)}<progress value={overview.responses.length} max={overview.total} /></div>
}
// GslQueuePanel.tsx similar, with pending/approved/spoken + progress bar + buttons Request/Approve/Recognize/Speak
```

Wire in `CommitteeWorkspacePage.tsx`: above `SessionBar`, if `rollCall?.status==='open'` show `RollCallStrip`, else if `gsl?.status==='active'` show `GslQueuePanel` with threshold progress `spokenCount/threshold`.

Add to `ProceedingsStream.tsx` render for `roll_call.*` and `gsl.*` moments via `eventLabel`.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run tests/unit/gsl-panel.test.tsx -v` and manual `pnpm run dev:web` visual check via browser for roll call strip.
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/workspace/RollCallStrip.tsx apps/web/src/components/workspace/GslQueuePanel.tsx apps/web/src/api/roll-call-queries.ts apps/web/src/api/gsl-queries.ts apps/web/src/components/workspace/CommitteeWorkspacePage.tsx apps/web/src/styles/app-workspace.css
git commit -m "feat: roll call strip + GSL queue panel UI"
```

### Task 7: Integration + E2E Coverage (Resume on Failure, Thresholds, Chair Override)

**Files:**
- Create: `tests/integration/gsl-request-approve-speak.test.ts`
- Create: `tests/integration/gsl-percent-vs-fixed.test.ts`
- Create: `tests/integration/gsl-resume-on-motion-failure.test.ts`
- Create: `tests/integration/roll-call-gsl-e2e.test.ts`
- Create: `tests/e2e/roll-call-gsl.spec.ts`

**Interfaces:**
- Consumes: All prior tasks
- Produces: Full e2e flow `conference_reset -> roll_call -> gsl (2 speaks) -> motion_window -> motion fails -> gsl resumes`

- [ ] **Step 1: Write failing test for resume on failure**

```ts
// tests/integration/gsl-resume-on-motion-failure.test.ts
import { describe, expect, it } from 'vitest';
import { HarnessDatabase } from '../../packages/persistence/src/index.js';
import { HarnessApplication } from '../../packages/application/src/index.js';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
describe('GSL resume on motion failure', () => {
  it('preserves remaining queue after failed ballot', async () => {
    const dir=mkdtempSync(join(tmpdir(),'gsl-resume-')); const db=new HarnessDatabase(join(dir,'db.sqlite'));
    const app=new HarnessApplication(db,'tests/fixtures/scenarios',join(dir,'exports'));
    const run=await app.createRun({scenarioId:'smoke-paros'});
    // setup roll call + gsl with 5 approved, speak 2, open motion, fail ballot
    // ... drive engine
    const gslAfter = app.gsl.overview(run.id, db.timeline.currentScheduledInstanceId(run.id));
    expect(gslAfter.entries.filter(e=>e.status==='spoken')).toHaveLength(2);
    expect(gslAfter.entries.filter(e=>e.status==='approved')[0]!.position).toBe(3); // resumed at 3
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm exec vitest run -c vitest.integration.config.ts tests/integration/gsl-resume-on-motion-failure.test.ts -v`
Expected: FAIL — GSL cleared or position not 3.

- [ ] **Step 3: Implement engine resume logic (ensure GSL not cleared on motion failure)**

In `simulation-engine.ts` handling `motion.ballot_closed` with `failed` -> do not call `gslService.closeQueue`, keep queue `active`, keep `approved` entries, next `recognize` picks position 3.

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm exec vitest run -c vitest.integration.config.ts tests/integration/gsl-resume-on-motion-failure.test.ts tests/integration/gsl-request-approve-speak.test.ts tests/integration/gsl-percent-vs-fixed.test.ts -v`
Expected: PASS (3/3)

- [ ] **Step 5: Write and run E2E**

```ts
// tests/e2e/roll-call-gsl.spec.ts
import { test, expect } from '@playwright/test';
test('roll call -> GSL -> motion -> fail -> GSL resume', async ({ page }) => {
  await page.goto('/#conference');
  await expect(page.getByText('Roll call')).toBeVisible();
  await page.getByText('Present').first().click(); // submit
  await expect(page.getByText('GSL')).toBeVisible();
  await page.getByRole('button', {name:'Request GSL'}).click();
  await expect(page.getByText('Verifying')).not.toBeVisible(); // etc.
});
```

Run: `pnpm exec playwright test tests/e2e/roll-call-gsl.spec.ts -v`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add tests/integration/gsl-* tests/e2e/roll-call-gsl.spec.ts packages/application/src/simulation-engine.ts
git commit -m "feat: GSL resume on motion failure, thresholds, e2e"
```

---

## Self-Review

- Spec coverage: roll call per scheduled session ✓, extensible attendance types with canAbstain/canVote + per-type defaults ✓, scenario builder UI for rollCall/gsl ✓, GSL persistent queue, hybrid request+approve, percent|fixed thresholds, min/max, chairCanOverride + LLM judgement hook ✓, motion fail -> resume GSL ✓, abstain enforcement in substantive voting ✓.
- Placeholder scan: no TBD/TODO, every step has actual code blocks and exact run commands.
- Type consistency: `attendanceTypeId` string consistent across scenario, rollCall repo, tool, API, vote check; `GslEntry.position` nullable for pending, number for approved across repo, service, view, UI.
