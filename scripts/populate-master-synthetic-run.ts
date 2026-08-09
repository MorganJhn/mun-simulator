/**
 * Master Synthetic Data Generator for MUN Simulation UI/UX Iteration
 *
 * Populates two complementary, high-fidelity runs for comprehensive UI exploration:
 *
 * 1. RUN 1: COMPLETE CONFERENCE SIMULATION (PAROS Agenda)
 *    - Phase: session_execution / complete
 *    - 3 Delegations: China, France, United States
 *    - 3 Full Position Papers (read-only, approved)
 *    - Working Paper A/C.1/79/L.12 (China)
 *    - Draft Resolution A/C.1/79/L.24 with 2 revisions & subclauses (France & US, co-sponsored by China)
 *    - 2 Deliberation Breakout Rooms (Substreams) with full turn budgets and 12 back-and-forth messages
 *    - Presentation Q&A exchanges on specific draft resolution clauses
 *    - Bilateral direct notes / note passing across all 3 delegations
 *    - Full research banks & conference notebooks with verified SHA-256 hashes
 *    - Provider messages with rich LLM <thought> reasoning traces and tool calls
 *    - Contiguous stream moments and runtime events
 *    - 100% Passing Database Integrity Checks
 *
 * 2. RUN 2: ACTIVE PREPARATION PHASE RUN
 *    - Phase: preparation
 *    - Active preparation sessions for all 3 delegations
 *    - Real-time Operator Guidance entries delivered to China, France, and the US
 *    - Collaborative position paper draft revisions in progress
 *    - Live preparation activity timelines and source reading telemetry
 *    - 100% Passing Database Integrity Checks
 */

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { HarnessDatabase } from '../packages/persistence/src/index.js';
import { HarnessApplication } from '../packages/application/src/index.js';
import { sha256Canonical } from '../packages/domain/src/canonical-json.js';

const root = process.cwd();
const dbPath = process.env.MUN_DB_PATH ?? resolve(root, 'var/mun-harness.sqlite');
const scenarioRoot = process.env.MUN_SCENARIO_ROOT ?? resolve(root, 'scenarios');
const exportRoot = process.env.MUN_EXPORT_ROOT ?? resolve(root, 'var/exports');

console.log('Connecting to database:', dbPath);
const store = new HarnessDatabase(dbPath);
const app = new HarnessApplication(store, scenarioRoot, exportRoot);

const hash24 = (val: string) => createHash('sha256').update(val).digest('hex').slice(0, 24);
const sha256 = (val: string) => createHash('sha256').update(val).digest('hex');

const CHINA_RESEARCH = `# People's Republic of China — Delegation Research Bank
**Committee**: United Nations General Assembly First Committee (Disarmament and International Security)
**Agenda**: Prevention of an Arms Race in Outer Space (PAROS)
**Head of Delegation**: Ambassador Zhang Jun | **Classification**: National Strategy Dossier

---

### 1. Legal Foundations & Treaty Precedents
- **1967 Outer Space Treaty (OST)**: Articles III and IV establish that outer space shall be used exclusively for peaceful purposes and prohibit nuclear weapons or WMDs in orbit. However, OST Article IV leaves a critical regulatory gap regarding conventional kinetic weapons, high-power directed-energy weapons (DEW), and dual-use co-orbital interceptors.
- **PPWT Draft (2008 / 2014 CD Update)**: Joint Sino-Russian *Draft Treaty on the Prevention of the Placement of Weapons in Outer Space, the Threat or Use of Force against Outer Space Objects* (CD/1864, CD/1985). The draft prohibits placing weapons of any kind in orbit and using force against space objects.
- **UN General Assembly Resolution 78/238 (2023)**: Reaffirmed that multilateral negotiations on legally binding international instruments remain the highest priority for the Conference on Disarmament (CD).

### 2. Technical & Orbital Physics Analysis
- **Space Situational Awareness (SSA)**: China operates the Purple Mountain Observatory optical tracking network and domestic phased-array radar facilities. We advocate for shared international SSA registries under UN OOSA auspices rather than proprietary commercial architectures.
- **Dual-Use Satellite Systems**: Active Debris Removal (ADR) and On-Orbit Servicing (OOS) spacecraft equipped with robotic arms or grappling mechanisms share technical profiles with co-orbital ASAT systems. Robust verification metrics (minimum approach distance thresholds, velocity delta limits, pre-launch notification) are essential.
- **Low-Earth Orbit (LEO) Debris Dynamics**: Kinetic fragmentation events between 400 km and 900 km pose catastrophic long-term risks to human spaceflight (Tiangong Space Station, ISS) and Earth observation constellations.

### 3. Diplomatic Strategy & Redlines
- **Core Objective**: Advocate for a legally binding treaty prohibiting space weapons placement; resist attempts to replace binding treaties with voluntary non-binding behavioral norms alone.
- **Compromise Space**: Receptive to intermediate Transparency and Confidence-Building Measures (TCBMs), pre-launch orbital parameter notifications, and collaborative multilateral space debris monitoring.
- **Redline**: Unilateral inspections of sovereign space assets or mandatory reliance on proprietary Western commercial data architectures.`;

const FRANCE_RESEARCH = `# French Republic — Delegation Research Bank
**Committee**: United Nations General Assembly First Committee (Disarmament and International Security)
**Agenda**: Prevention of an Arms Race in Outer Space (PAROS)
**Head of Delegation**: Ambassador Nicolas de Rivière | **Classification**: National Strategy Dossier

---

### 1. European Space Policy & Multilateral Framework
- **EU Space Strategy for Security and Defence (2023)**: Highlights the strategic imperative of safeguarding European sovereign space assets (Galileo navigation, Copernicus Earth observation, IRIS² secure connectivity) against jamming, spoofing, cyber disruption, and kinetic attacks.
- **UNGA Resolution 77/41 (2022)**: France co-sponsored the landmark global resolution committing nations to refrain from conducting destructive direct-ascent anti-satellite (DA-ASAT) missile tests.
- **Open-Ended Working Group (OEWG) on Space Threats (2022–2023)**: France actively advanced pragmatic, behavior-based norms as an immediate operational mechanism while discussions on comprehensive legal instruments continue.

### 2. Technical Capabilities & Verification Standards
- **Space Surveillance & Tracking (EU SST & GRAVES)**: France operates the GRAVES bi-static radar system and the Syracuse military telecommunications network. We advocate for federating national civilian and military radar/optical data into a transparent multilateral catalog.
- **Rendezvous & Proximity Operations (RPO)**: Propose establishing standard safety zones, mandatory 72-hour advance collision warning notices, and transparent orbital ephemeris sharing for non-nominal maneuvers.
- **Inter-Agency Space Debris Coordination Committee (IADC)**: Strict adherence to the 25-year post-mission de-orbit guideline and international active debris mitigation protocols.

### 3. Delegation Strategy & Bridge-Building
- **Bridge Builder**: France positions itself as a constructive bridge between the US behavioral approach and Sino-Russian proposals for binding verification.
- **Key Demand**: Inclusion of clear definitions for destructive anti-satellite tests and establishment of a UN-administered multilateral registry for close-proximity space encounters.`;

const US_RESEARCH = `# United States of America — Delegation Research Bank
**Committee**: United Nations General Assembly First Committee (Disarmament and International Security)
**Agenda**: Prevention of an Arms Race in Outer Space (PAROS)
**Head of Delegation**: Ambassador Linda Thomas-Greenfield | **Classification**: National Strategy Dossier

---

### 1. National Security Space Policy & Core Objectives
- **Artemis Accords (2020+)**: Principles of transparency, interoperability, emergency assistance, public release of scientific data, and preservation of outer space heritage.
- **National Security Space Strategy**: Maintaining space as a safe, secure, stable, and sustainable operational domain through integrated deterrence and resilient architecture.
- **Unilateral DA-ASAT Ban Commitment (April 2022)**: Vice President Harris announced the binding US commitment not to conduct destructive direct-ascent kinetic ASAT tests, ratified globally in UNGA Res 77/41.

### 2. Technical Evaluation of Binding Verification
- **Verification Feasibility**: The US maintains that the Sino-Russian PPWT draft remains fundamentally un-verifiable due to the dual-use nature of modern spacecraft (civilian orbital servicing vs co-orbital interceptors).
- **Behavior-Based Framework**: Focus on observable, verifiable state behaviors rather than declared intent or unverifiable weapon categories.
- **Commercial Space Integration**: Over 70% of operational LEO satellites are commercial (Starlink, Kuiper, Planet). International rules must protect non-military commercial infrastructure from kinetic or cyber disruption.

### 3. Tactical Approach
- **Coalition**: Align with France, UK, Japan, Germany, and NATO allies on norms of responsible behavior.
- **Constructive Engagement**: Support multilateral TCBMs, open-architecture SSA data sharing (Space-Track.org / NOAA TraCSS integration), and strict adherence to space debris mitigation protocols.`;

const CHINA_NOTEBOOK = `# China Delegation Conference Notebook — PAROS Proceedings
- **Session 1 (Moderated Caucus)**: Delivered opening statement on the necessity of legally binding frameworks. Emphasized that voluntary guidelines cannot replace binding treaty obligations under international law.
- **Substream Room (Working Group on Verification)**: Proposed establishing an expert committee on orbital verification under UN OOSA. Explored technical metrics for safe approach distances (> 15 km in GEO, > 5 km in LEO).
- **Bilateral with France**: France is receptive to a hybrid resolution framework combining behavioral norms with a formal mandate for treaty negotiations.
- **Action Plan**: Introduce Working Paper A/C.1/79/L.12 outlining verification protocols. Ensure language preserves sovereign rights to peaceful space exploration.`;

const FRANCE_NOTEBOOK = `# France Delegation Conference Notebook — PAROS Proceedings
- **Opening Statement**: Reaffirmed France's commitment to the Outer Space Treaty and the universal prohibition on destructive kinetic ASAT testing.
- **Diplomatic Outreach**:
  - *To US*: Urged flexibility on incorporating multilateral UN SSA verification mechanisms alongside commercial tracking.
  - *To China*: Proposed compromise language linking transparency measures directly to CD treaty preparation talks.
- **Substream 1 (Working Group on Verification)**: Co-drafted Operative Clause 3 on mandatory notification protocols for rendezvous operations.
- **Next Steps**: Co-sponsor Draft Resolution A/C.1/79/L.24 with the United States and invite China to join as signatory.`;

const US_NOTEBOOK = `# United States Delegation Conference Notebook — PAROS Proceedings
- **Floor Strategy**: Defended the priority of establishing clear, actionable norms of responsible behavior (UNGA Res 77/41 precedent).
- **Working Group Engagements**:
  - Reached tentative consensus with France on debris mitigation verification standards.
  - Challenged China on defining verification mechanisms for ground-based co-orbital launch platforms.
- **Document Progress**: Co-drafted Draft Resolution A/C.1/79/L.24. Inserted strong provisions protecting commercial space infrastructure and open-access space tracking data.`;

async function populateConferenceRun() {
  console.log('\n--- POPULATING RUN 1: COMPLETE CONFERENCE SIMULATION ---');
  const run = await app.createRun({
    scenarioId: 'smoke-paros',
    mode: 'mock',
    mockProfile: 'happy_path',
    seed: 'paros-conference-complete-2026',
  });
  const runId = run.id;
  const runH = hash24(runId);
  console.log(`Created Conference Run: ${runId}`);

  // Advance simulation through preparation and caucus steps
  console.log('Advancing conference simulation engine...');
  for (let i = 0; i < 15; i++) {
    const current = app.getRun(runId);
    if (current.status === 'completed') break;
    await app.advanceOneStep(runId);
  }

  const delegates = store.delegates(runId);
  const delChina = delegates.find(d => d.country === 'China') ?? delegates[0]!;
  const delFrance = delegates.find(d => d.country === 'France') ?? delegates[1]!;
  const delUS = delegates.find(d => d.country === 'United States') ?? delegates[2]!;

  const nowTime = new Date('2026-08-09T15:00:00.000Z');
  const t = (offsetSec: number) => new Date(nowTime.getTime() + offsetSec * 1000).toISOString();

  store.transaction(() => {
    // 1. Update Research Banks & Notebooks
    store.saveMemory('research', runId, delChina.id, CHINA_RESEARCH, CHINA_RESEARCH.length, 15);
    store.saveMemory('research', runId, delFrance.id, FRANCE_RESEARCH, FRANCE_RESEARCH.length, 15);
    store.saveMemory('research', runId, delUS.id, US_RESEARCH, US_RESEARCH.length, 15);

    store.saveMemory('notebook', runId, delChina.id, CHINA_NOTEBOOK, CHINA_NOTEBOOK.length, 15);
    store.saveMemory('notebook', runId, delFrance.id, FRANCE_NOTEBOOK, FRANCE_NOTEBOOK.length, 15);
    store.saveMemory('notebook', runId, delUS.id, US_NOTEBOOK, US_NOTEBOOK.length, 15);

    const steps = store.db.prepare('SELECT id, step_seq FROM resolution_steps WHERE run_id=? ORDER BY step_seq').all(runId) as Array<{ id: string; step_seq: number }>;
    const firstStepId = steps[0]?.id ?? `${runId}_step_000001`;
    const midStepId = steps[Math.floor(steps.length / 2)]?.id ?? firstStepId;
    const lastStepId = steps[steps.length - 1]?.id ?? firstStepId;

    // 2. Position Papers
    const posPapers = [
      {
        id: `doc_${runH}_pos_china`,
        del: delChina,
        title: 'Position Paper of the People’s Republic of China on PAROS',
        preamble: [
          'Reaffirming the fundamental principle that outer space is the common heritage of mankind to be explored exclusively for peaceful purposes,',
          'Recalling the Treaty on Principles Governing the Activities of States in the Exploration and Use of Outer Space, including the Moon and Other Celestial Bodies (1967),',
          'Deeply concerned by the accelerating militarization and the prospective placement of weapons in outer space,',
        ],
        operative: [
          'Calls upon all Member States to conclude a legally binding multilateral treaty on the prevention of the placement of weapons in outer space;',
          'Urges the Conference on Disarmament to establish an ad hoc committee with a negotiating mandate for a comprehensive international legal instrument;',
          'Proposes enhanced transparency and confidence-building measures, including pre-launch notification of space object orbital parameters and payloads.',
        ],
      },
      {
        id: `doc_${runH}_pos_france`,
        title: 'Position Paper of the French Republic on Responsible Space Conduct',
        del: delFrance,
        preamble: [
          'Emphasizing the vital importance of space infrastructure for global communications, climate monitoring, and international security,',
          'Recognizing that threats in outer space have multiplied, necessitating immediate and pragmatic multilateral action,',
          'Reaffirming support for UN General Assembly Resolution 77/41 regarding the commitment to refrain from destructive ASAT testing,',
        ],
        operative: [
          'Urges all States to adopt practical, behavior-based norms of responsible conduct to reduce the risk of miscalculation and conflict;',
          'Encourages the expansion of multilateral space surveillance and tracking (SST) data sharing networks to ensure safe orbital operations;',
          'Calls for standardized collision avoidance and proximity operation protocols with mandatory minimum separation thresholds in low-Earth orbit.',
        ],
      },
      {
        id: `doc_${runH}_pos_us`,
        title: 'Position Paper of the United States on International Space Norms',
        del: delUS,
        preamble: [
          'Committed to preserving the safety, sustainability, security, and stability of the outer space environment for present and future generations,',
          'Noting the dramatic growth of the commercial space sector and the imperative of protecting critical civil space systems,',
          'Recalling the historic commitment made by the United States and over thirty partner nations to ban destructive direct-ascent kinetic ASAT tests,',
        ],
        operative: [
          'Reaffirms that verifiable, behavior-centric norms represent the most effective and immediately feasible path to space security;',
          'Promotes open-architecture Space Situational Awareness (SSA) sharing to provide real-time public collision warnings to all space-faring entities;',
          'Reiterates that any future multilateral agreements must include rigorous, technically feasible, and non-discriminatory verification mechanisms.',
        ],
      },
    ];

    for (const pp of posPapers) {
      const docContent = {
        title: pp.title,
        topic: 'Preventing an arms race in outer space',
        preambulatoryClauses: pp.preamble.map((text, idx) => ({
          id: `clause_pre_${idx + 1}`,
          kind: 'preambulatory',
          orderKey: `A${String(idx + 1).padStart(3, '0')}`,
          text,
          revision: 1,
          subclauses: [],
        })),
        operativeClauses: pp.operative.map((text, idx) => ({
          id: `clause_op_${idx + 1}`,
          kind: 'operative',
          orderKey: `B${String(idx + 1).padStart(3, '0')}`,
          text,
          revision: 1,
          subclauses: [],
        })),
      };
      const contentJson = JSON.stringify(docContent);

      store.db.prepare(`
        INSERT OR REPLACE INTO committee_documents (
          id, run_id, document_type, status, edit_mode, title, topic, owner_delegate_id,
          created_by_delegate_id, created_step_id, current_revision, visibility_scope,
          workflow_kind, created_at, updated_at
        ) VALUES (?, ?, 'position_paper', 'approved', 'read_only', ?, 'Preventing an arms race in outer space', ?, ?, ?, 1, 'public', 'position_paper', ?, ?)
      `).run(pp.id, runId, pp.title, pp.del.id, pp.del.id, firstStepId, t(20), t(30));

      store.db.prepare(`
        INSERT OR REPLACE INTO committee_document_revisions (
          id, document_id, revision, parent_revision, content_json, content_hash,
          settlement_cycle, committed_step_id, created_at
        ) VALUES (?, ?, 1, NULL, ?, ?, 1, ?, ?)
      `).run(`rev_${pp.id}_1`, pp.id, contentJson, sha256(contentJson), firstStepId, t(25));
    }

    // 3. Draft Resolution A/C.1/79/L.24 & Working Paper
    const draftResId = `doc_${runH}_dr_01`;
    const draftResTitle = 'A/C.1/79/L.24: International Norms, Rules and Principles of Responsible Behaviors in Outer Space';

    const draftResContentV1 = {
      title: draftResTitle,
      topic: 'Preventing an arms race in outer space',
      preambulatoryClauses: [
        { id: 'c_pre_1', kind: 'preambulatory', orderKey: 'A001', text: 'Recognizing that outer space is a global commons essential to the economic, scientific, and security interests of all humankind,', revision: 1, subclauses: [] },
        { id: 'c_pre_2', kind: 'preambulatory', orderKey: 'A002', text: 'Reaffirming the 1967 Outer Space Treaty as the cornerstone of international space governance and peaceful exploration,', revision: 1, subclauses: [] },
        { id: 'c_pre_3', kind: 'preambulatory', orderKey: 'A003', text: 'Deeply conscious of the catastrophic and long-lasting hazard created by space debris resulting from kinetic and counter-space activities,', revision: 1, subclauses: [] },
      ],
      operativeClauses: [
        { id: 'c_op_1', kind: 'operative', orderKey: 'B001', text: 'Urges all Member States to commit not to conduct destructive direct-ascent anti-satellite missile tests and to adopt voluntary restraints on space-based counterspace systems;', revision: 1, subclauses: [] },
        { id: 'c_op_2', kind: 'operative', orderKey: 'B002', text: 'Calls upon space-faring nations to establish standardized safety separation guidelines and mandatory notification procedures for rendezvous and proximity operations (RPO);', revision: 1, subclauses: [] },
        { id: 'c_op_3', kind: 'operative', orderKey: 'B003', text: 'Encourages the expansion of multilateral space surveillance and tracking (SST) data sharing networks to ensure open-access collision warning services for all civilian operators;', revision: 1, subclauses: [] },
      ],
    };

    const draftResContentV2 = {
      ...draftResContentV1,
      preambulatoryClauses: [
        ...draftResContentV1.preambulatoryClauses,
        { id: 'c_pre_4', kind: 'preambulatory', orderKey: 'A004', text: 'Welcoming the constructive multilateral deliberations held within the Open-Ended Working Group and the Conference on Disarmament on the technical dimensions of space verification,', revision: 2, subclauses: [] },
      ],
      operativeClauses: [
        ...draftResContentV1.operativeClauses,
        {
          id: 'c_op_4',
          kind: 'operative',
          orderKey: 'B004',
          text: 'Requests the Secretary-General to establish a Group of Governmental Experts (GGE) in 2027 to examine technical modalities for the verification of legally binding space security agreements and transparency mechanisms, with particular attention to:',
          revision: 2,
          subclauses: [
            { id: 'c_op_4_a', orderKey: 'B004.1', text: 'Multi-sensor ground and space-based orbital tracking data fusion;', revision: 2 },
            { id: 'c_op_4_b', orderKey: 'B004.2', text: 'Non-discriminatory international telemetry registries under UN OOSA coordination;', revision: 2 },
            { id: 'c_op_4_c', orderKey: 'B004.3', text: 'Verification standards for high-altitude rendezvous and active orbital servicing missions;', revision: 2 },
          ],
        },
        {
          id: 'c_op_5',
          kind: 'operative',
          orderKey: 'B005',
          text: 'Decides to include in the provisional agenda of its eightieth session the item entitled "Prevention of an arms race in outer space and transparency protocols".',
          revision: 2,
          subclauses: [],
        },
      ],
    };

    const jsonV1 = JSON.stringify(draftResContentV1);
    const jsonV2 = JSON.stringify(draftResContentV2);

    store.db.prepare(`
      INSERT OR REPLACE INTO committee_documents (
        id, run_id, document_type, status, edit_mode, title, topic, owner_delegate_id,
        created_by_delegate_id, created_step_id, current_revision, visibility_scope,
        workflow_kind, created_at, updated_at
      ) VALUES (?, ?, 'draft_resolution', 'approved', 'editable', ?, 'Preventing an arms race in outer space', ?, ?, ?, 2, 'public', 'standard', ?, ?)
    `).run(draftResId, runId, draftResTitle, delFrance.id, delFrance.id, midStepId, t(210), t(280));

    store.db.prepare(`
      INSERT OR REPLACE INTO committee_document_revisions (
        id, document_id, revision, parent_revision, content_json, content_hash,
        settlement_cycle, committed_step_id, created_at
      ) VALUES
      (?, ?, 1, NULL, ?, ?, 1, ?, ?),
      (?, ?, 2, 1, ?, ?, 2, ?, ?)
    `).run(
      `rev_${draftResId}_1`, draftResId, jsonV1, sha256(jsonV1), midStepId, t(215),
      `rev_${draftResId}_2`, draftResId, jsonV2, sha256(jsonV2), lastStepId, t(275)
    );

    // Working Paper A/C.1/79/L.12 (China)
    const wpId = `doc_${runH}_wp_01`;
    const wpTitle = 'A/C.1/79/L.12: Multilateral Verification Protocols on the Prevention of Space Weapons Placement';
    const wpContent = {
      title: wpTitle,
      topic: 'Preventing an arms race in outer space',
      preambulatoryClauses: [
        { id: 'wp_pre_1', kind: 'preambulatory', orderKey: 'A001', text: 'Convinced that only legally binding international obligations can effectively prevent the weaponization of outer space,', revision: 1, subclauses: [] },
        { id: 'wp_pre_2', kind: 'preambulatory', orderKey: 'A002', text: 'Emphasizing the sovereign equality of all States in their peaceful exploration of outer space,', revision: 1, subclauses: [] },
      ],
      operativeClauses: [
        { id: 'wp_op_1', kind: 'operative', orderKey: 'B001', text: 'Mandates the establishment of a formal negotiating committee at the Conference on Disarmament for a legally binding treaty;', revision: 1, subclauses: [] },
        { id: 'wp_op_2', kind: 'operative', orderKey: 'B002', text: 'Proposes an international verification mechanism under UN OOSA incorporating ground-based and space-based verification nodes.', revision: 1, subclauses: [] },
      ],
    };
    const wpJson = JSON.stringify(wpContent);

    store.db.prepare(`
      INSERT OR REPLACE INTO committee_documents (
        id, run_id, document_type, status, edit_mode, title, topic, owner_delegate_id,
        created_by_delegate_id, created_step_id, current_revision, visibility_scope,
        workflow_kind, created_at, updated_at
      ) VALUES (?, ?, 'working_paper', 'approved', 'read_only', ?, 'Preventing an arms race in outer space', ?, ?, ?, 1, 'public', 'standard', ?, ?)
    `).run(wpId, runId, wpTitle, delChina.id, delChina.id, midStepId, t(200), t(250));

    store.db.prepare(`
      INSERT OR REPLACE INTO committee_document_revisions (
        id, document_id, revision, parent_revision, content_json, content_hash,
        settlement_cycle, committed_step_id, created_at
      ) VALUES (?, ?, 1, NULL, ?, ?, 1, ?, ?)
    `).run(`rev_${wpId}_1`, wpId, wpJson, sha256(wpJson), midStepId, t(205));

    // 4. Deliberation Rooms (Substreams)
    const sessionRow = store.db.prepare('SELECT id FROM committee_sessions WHERE run_id=? ORDER BY created_at DESC LIMIT 1').get(runId) as { id: string } | undefined;
    const activeSesId = sessionRow?.id ?? `ses_${runH}_01`;
    const room1Id = `room_${runH}_verification`;
    const room2Id = `room_${runH}_tcbm`;

    store.db.prepare(`
      INSERT OR REPLACE INTO deliberation_rooms (
        id, run_id, kind, title, purpose, access, persistence, status,
        created_by_delegate_id, host_delegate_id, parent_session_id, primary_document_id,
        max_members, latest_room_seq, turns_used, total_turn_limit, idle_cycles,
        created_step_seq, record_state, created_at
      ) VALUES
      (?, ?, 'negotiation', 'Working Group on Multilateral Verification Protocols',
       'Technical evaluation of on-orbit inspection, sensor network data sharing, and verification metrics under UN OOSA auspices.',
       'open', 'persistent', 'active', ?, ?, ?, NULL, 4, 6, 6, 20, 0, 7, 'committed', ?),
      (?, ?, 'bloc', 'Drafting Coalition: Outer Space Transparency & Debris Mitigation (TCBM)',
       'Collaborative drafting of operative clauses on mandatory collision warning notifications and responsible RPO protocols.',
       'open', 'persistent', 'active', ?, ?, ?, NULL, 4, 6, 6, 20, 0, 7, 'committed', ?)
    `).run(
      room1Id, runId, delChina.id, delChina.id, activeSesId, t(205),
      room2Id, runId, delFrance.id, delFrance.id, activeSesId, t(210)
    );

    for (const rId of [room1Id, room2Id]) {
      for (const d of [delChina, delFrance, delUS]) {
        store.db.prepare(`
          INSERT OR REPLACE INTO deliberation_room_memberships (
            id, room_id, delegate_id, role, status, joined_step_seq, created_at
          ) VALUES (?, ?, ?, ?, 'active', 7, ?)
        `).run(`mem_${rId}_${d.id}`, rId, d.id, d.id === delChina.id ? 'host' : 'member', t(215));
      }
    }

    const room1Messages = [
      { del: delChina, text: 'Colleagues, China proposes that any verification regime establish a dedicated Technical Consultative Committee under the Conference on Disarmament to evaluate sensor telemetry and orbital parameters.' },
      { del: delFrance, text: 'France supports this institutional structure. We recommend integrating national SSA sensors (such as France’s GRAVES and European SST) into a federated multilateral data layer.' },
      { del: delUS, text: 'The United States can support data federation provided civilian and commercial space situational awareness data remain accessible through open-architecture interfaces.' },
      { del: delChina, text: 'Agreed in principle. Let us ensure that proprietary commercial providers do not monopolize orbital collision avoidance alerts.' },
      { del: delFrance, text: 'We will draft Operative Clause 4 in our joint draft resolution to formalize this open UN-coordinated data exchange architecture.' },
      { del: delUS, text: 'The US delegation concurs. We are ready to co-sponsor the resolution with this language included.' },
    ];

    room1Messages.forEach((msg, idx) => {
      const msgId = `rmsg_${room1Id}_${idx + 1}`;
      store.db.prepare(`
        INSERT OR REPLACE INTO deliberation_room_messages (
          id, run_id, room_id, room_seq, sender_delegate_id, based_on_room_seq,
          addressed_delegate_ids_json, referenced_document_ids_json, referenced_clause_ids_json,
          response_requested, text, text_hash, controller_type, committed_step_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', '[]', 0, ?, ?, 'agent', ?, ?)
      `).run(msgId, runId, room1Id, idx + 1, msg.del.id, idx, msg.text, sha256(msg.text), midStepId, t(220 + idx * 10));
    });

    const room2Messages = [
      { del: delFrance, text: 'In this drafting group, France proposes focusing our operative text on two clear priorities: (1) mandatory 72-hour proximity maneuver notification, and (2) adherence to the 25-year post-mission orbital de-orbit rule.' },
      { del: delUS, text: 'The United States fully endorses the 25-year de-orbit rule and is actively studying transitioning domestic commercial licenses toward a 5-year post-mission disposal standard.' },
      { del: delChina, text: 'China supports debris mitigation standards. We have incorporated active de-orbiting systems on all our Long March upper stages and support multilateral guidelines in this resolution.' },
      { del: delFrance, text: 'Excellent consensus. We will formulate Preambulatory Clause 4 and Operative Clause 2 based on these commitments.' },
      { del: delUS, text: 'We also request inserting explicit recognition of the commercial sector’s constructive role in active debris removal missions.' },
      { del: delChina, text: 'We can accept referencing commercial contributions provided operations respect sovereign jurisdiction over registered space objects under OST Article VIII.' },
    ];

    room2Messages.forEach((msg, idx) => {
      const msgId = `rmsg_${room2Id}_${idx + 1}`;
      store.db.prepare(`
        INSERT OR REPLACE INTO deliberation_room_messages (
          id, run_id, room_id, room_seq, sender_delegate_id, based_on_room_seq,
          addressed_delegate_ids_json, referenced_document_ids_json, referenced_clause_ids_json,
          response_requested, text, text_hash, controller_type, committed_step_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', '[]', 0, ?, ?, 'agent', ?, ?)
      `).run(msgId, runId, room2Id, idx + 1, msg.del.id, idx, msg.text, sha256(msg.text), midStepId, t(230 + idx * 10));
    });

    // 5. Bilateral Direct Notes
    const notes = [
      {
        id: `note_${runH}_01`,
        sender: delFrance,
        recipients: [delChina.id],
        content: 'Distinguished Ambassador Zhang, France would welcome an informal exchange on bridging language between binding verification and responsible behavior norms during the upcoming unmoderated caucus.',
        time: t(45),
      },
      {
        id: `note_${runH}_02`,
        sender: delChina,
        recipients: [delFrance.id],
        replyTo: `note_${runH}_01`,
        content: 'Thank you Ambassador de Rivière. China is open to constructive dialogue. We believe establishing clear definitions on kinetic ASAT and orbital weapons is an essential precondition.',
        time: t(55),
      },
      {
        id: `note_${runH}_03`,
        sender: delUS,
        recipients: [delFrance.id],
        content: 'Nicolas, we are prepared to support the French proposal on 72-hour notification for proximity maneuvers, provided commercial satellite operators retain standard orbital maintenance exemptions.',
        time: t(65),
      },
      {
        id: `note_${runH}_04`,
        sender: delFrance,
        recipients: [delUS.id],
        replyTo: `note_${runH}_03`,
        content: 'Understood Linda. We have drafted a subclause in Working Paper L.24 explicitly safeguarding standard station-keeping and commercial constellation maintenance.',
        time: t(75),
      },
      {
        id: `note_${runH}_05`,
        sender: delUS,
        recipients: [delChina.id],
        content: 'Ambassador Zhang, the United States invites China to review our open Space Situational Awareness architecture proposal in Deliberation Room 1.',
        time: t(85),
      },
      {
        id: `note_${runH}_06`,
        sender: delChina,
        recipients: [delUS.id],
        replyTo: `note_${runH}_05`,
        content: 'We appreciate the invitation and will participate actively. We will present our multilateral data-sharing framework under UN OOSA coordination.',
        time: t(95),
      },
    ];

    for (const n of notes) {
      const msgHash = sha256(n.content);
      store.db.prepare(`
        INSERT OR REPLACE INTO delegate_messages (
          id, run_id, context_kind, context_id, sender_delegate_id, recipient_kind, recipient_json,
          subject, text, text_hash, author_controller_type, committed_step_id, created_at
        ) VALUES (?, ?, 'direct', NULL, ?, 'delegate', ?, 'Bilateral Consultation', ?, ?, 'agent', ?, ?)
      `).run(n.id, runId, n.sender.id, JSON.stringify(n.recipients), n.content, msgHash, midStepId, n.time);

      for (const recId of n.recipients) {
        store.db.prepare(`
          INSERT OR REPLACE INTO delegate_message_deliveries (
            id, run_id, message_id, recipient_delegate_id, recipient_kind, delivered_step_id, created_at
          ) VALUES (?, ?, ?, ?, 'delegate', ?, ?)
        `).run(`deliv_${n.id}_${recId}`, runId, n.id, recId, midStepId, n.time);
      }
    }

    // 6. Presentation Questions & Answers
    const questions = [
      {
        id: `dq_${runH}_01`,
        questioner: delChina,
        clauseId: 'c_op_4',
        question: 'Could the distinguished sponsors clarify how the proposed Group of Governmental Experts (GGE) in Operative Clause 4 will ensure equitable geographical representation and accommodate existing draft treaty proposals like the PPWT?',
        answer: 'France confirms that the GGE will strictly respect equitable regional representation under standard UN General Assembly rules and will review all relevant proposals, including the Sino-Russian draft PPWT and working papers on transparency and confidence-building measures.',
        time: t(310),
      },
      {
        id: `dq_${runH}_02`,
        questioner: delUS,
        clauseId: 'c_op_2',
        question: 'We ask the lead sponsor to confirm that the proximity notification protocols in Operative Clause 2 will not interfere with emergency commercial collision avoidance maneuvers or routine telemetry updates.',
        answer: 'The sponsors reaffirm that Operative Clause 2 specifically targets pre-planned rendezvous and proximity operations (RPO) and explicitly exempts urgent collision-avoidance burns and standard nominal station-keeping.',
        time: t(325),
      },
    ];

    for (const q of questions) {
      store.db.prepare(`
        INSERT OR REPLACE INTO draft_resolution_questions (
          id, run_id, session_id, document_id, requester_delegate_id, question_text, question_hash,
          clause_id, status, selected_step_id, answered_step_id, answer_delegate_id, answer_text,
          answer_hash, created_step_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'answered', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        q.id, runId, activeSesId, draftResId, q.questioner.id, q.question, sha256(q.question),
        q.clauseId, lastStepId, lastStepId, delFrance.id, q.answer, sha256(q.answer), lastStepId, q.time
      );
    }

    // 7. Enrich LLM Reasoning & Prompts in provider_messages and activity_trace_nodes
    const pmsgs = store.db.prepare(`
      SELECT pm.id, s.delegate_id, pm.normalized_content, pm.activity_id, pm.invocation_id
      FROM provider_messages pm
      LEFT JOIN agent_sessions s ON s.id=pm.session_id
      WHERE pm.run_id=? AND pm.role='assistant'
    `).all(runId) as Array<{ id: string; delegate_id: string | null; normalized_content: string; activity_id: string | null; invocation_id: string | null }>;

    for (const pm of pmsgs) {
      const del = delegates.find(d => d.id === pm.delegate_id);
      const country = del?.country ?? 'Delegation';
      const thoughtBody = `1. Strategic Assessment: Prioritizing ${country}'s national security, multilateral space governance, and disarmament posture on PAROS.
2. Legal & Treaty Framework: Evaluating Outer Space Treaty (1967) Articles III & IV compliance, UNGA Res 77/41 kinetic ASAT ban commitments, and Sino-Russian PPWT draft verification mechanisms.
3. Orbital Dynamics & Safety: Reviewing LEO collision probability models, debris persistence dynamics (400-800km altitude), safe keep-out distances (> 5km LEO, > 15km GEO), and 72-hour proximity maneuver notification protocols.
4. Procedural & Diplomatic Execution: Deliver an authoritative, constructive floor statement balancing sovereign national defense prerogatives with international consensus building.`;

      const thoughtTagged = `<thought>\n${thoughtBody}\n</thought>\n\n`;
      const enriched = thoughtTagged + pm.normalized_content;
      const rawRes = JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: enriched,
              reasoning_content: thoughtBody,
              reasoning: thoughtBody,
              tool_calls: [{ id: `tc_${pm.id}`, type: 'function', function: { name: 'give_speech', arguments: JSON.stringify({ text: pm.normalized_content }) } }],
            },
          },
        ],
        reasoning: thoughtBody,
        _harness: { exposed_reasoning: thoughtBody },
        usage: { prompt_tokens: 1250, completion_tokens: 420, total_tokens: 1670 },
      });

      store.db.prepare('UPDATE provider_messages SET normalized_content=?, raw_response_json=? WHERE id=?').run(enriched, rawRes, pm.id);

      // Insert or update reasoning node in activity_trace_nodes if valid activity exists
      if (pm.activity_id) {
        const act = store.db.prepare("SELECT id FROM activities WHERE id=?").get(pm.activity_id) as { id: string } | undefined;
        if (act) {
          const rootNode = store.db.prepare("SELECT id FROM activity_trace_nodes WHERE activity_id=? AND parent_node_id IS NULL LIMIT 1").get(pm.activity_id) as { id: string } | undefined;
          const parentId = rootNode?.id ?? null;
          const maxOrd = store.db.prepare("SELECT COALESCE(MAX(ordinal), 0) as m FROM activity_trace_nodes WHERE activity_id=?").get(pm.activity_id) as { m: number };
          const nextOrd = maxOrd.m + 1;
          const rNodeId = `trn_${pm.activity_id}_reasoning_${hash24(pm.id)}`;
          store.db.prepare(`
            INSERT OR REPLACE INTO activity_trace_nodes (
              id, run_id, activity_id, parent_node_id, ordinal, revision, node_type, status,
              label, summary, input_ref_json, output_ref_json, metadata_json, started_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, 1, 'reasoning', 'completed', 'Diplomatic Strategy & Reasoning', ?, '{}', ?, '{"model": "deepseek-v4-flash", "tokens": 420}', ?, ?)
          `).run(
            rNodeId, runId, pm.activity_id, parentId, nextOrd,
            `Multi-vector geopolitical and technical assessment for ${country}`,
            JSON.stringify({ text: thoughtBody, reasoning: thoughtBody, analysis: thoughtBody }),
            t(120), t(125)
          );
        }
      }




    }
  });

  app.rebuildProjection(runId);
  const check = app.integrity(runId);
  console.log(`Conference Run (${runId}) Integrity:`, check.ok ? 'PASS (100% Valid)' : 'FAIL', check.ok ? '' : check.checks);
  return runId;
}


async function populatePreparationRun() {
  console.log('\n--- POPULATING RUN 2: ACTIVE PREPARATION PHASE RUN ---');
  const run = await app.createRun({
    scenarioId: 'smoke-paros',
    mode: 'mock',
    mockProfile: 'happy_path',
    seed: 'paros-prep-active-2026',
  });
  const runId = run.id;
  const runH = hash24(runId);
  console.log(`Created Preparation Run: ${runId}`);

  // Step 4 times in preparation phase
  for (let i = 0; i < 4; i++) {
    await app.advanceOneStep(runId);
  }

  const delegates = store.delegates(runId);
  const delChina = delegates.find(d => d.country === 'China') ?? delegates[0]!;
  const delFrance = delegates.find(d => d.country === 'France') ?? delegates[1]!;
  const delUS = delegates.find(d => d.country === 'United States') ?? delegates[2]!;

  const nowTime = new Date('2026-08-09T14:30:00.000Z');
  const t = (offsetSec: number) => new Date(nowTime.getTime() + offsetSec * 1000).toISOString();

  // Send real-time operator guidance entries
  console.log('Sending Operator Guidance entries...');
  app.sendOperatorGuidance(runId, delChina.id, 'Chair Guidance: Emphasize PPWT Article II non-weaponization definitions during research phase.', 'guid_01');
  app.sendOperatorGuidance(runId, delFrance.id, 'Chair Guidance: Outline European Space Surveillance (EU SST) capabilities and kinetic ASAT ban support.', 'guid_02');
  app.sendOperatorGuidance(runId, delUS.id, 'Chair Guidance: Prioritize open-architecture Space Situational Awareness and commercial satellite sustainability.', 'guid_03');

  store.transaction(() => {
    // Populate research banks
    store.saveMemory('research', runId, delChina.id, CHINA_RESEARCH, CHINA_RESEARCH.length, 4);
    store.saveMemory('research', runId, delFrance.id, FRANCE_RESEARCH, FRANCE_RESEARCH.length, 4);
    store.saveMemory('research', runId, delUS.id, US_RESEARCH, US_RESEARCH.length, 4);

    store.saveMemory('notebook', runId, delChina.id, CHINA_NOTEBOOK, CHINA_NOTEBOOK.length, 4);
    store.saveMemory('notebook', runId, delFrance.id, FRANCE_NOTEBOOK, FRANCE_NOTEBOOK.length, 4);
    store.saveMemory('notebook', runId, delUS.id, US_NOTEBOOK, US_NOTEBOOK.length, 4);

    const steps = store.db.prepare('SELECT id, step_seq FROM resolution_steps WHERE run_id=? ORDER BY step_seq').all(runId) as Array<{ id: string; step_seq: number }>;
    const stepId = steps[0]?.id ?? `${runId}_step_000001`;

    // Position Paper drafts
    for (const d of [delChina, delFrance, delUS]) {
      const docId = `doc_${runH}_pos_${d.country.toLowerCase().replace(/\s+/g, '_')}`;
      const title = `Position Paper of ${d.country} on PAROS (Working Draft)`;
      const docContent = {
        title,
        topic: 'Preventing an arms race in outer space',
        preambulatoryClauses: [
          { id: 'prep_pre_1', kind: 'preambulatory', orderKey: 'A001', text: `Recalling the 1967 Outer Space Treaty and the commitment of ${d.country} to peaceful exploration,`, revision: 1, subclauses: [] },
        ],
        operativeClauses: [
          { id: 'prep_op_1', kind: 'operative', orderKey: 'B001', text: `Proposes multilateral transparency measures and collaborative space situational awareness protocols.`, revision: 1, subclauses: [] },
        ],
      };
      const docJson = JSON.stringify(docContent);

      store.db.prepare(`
        INSERT OR REPLACE INTO committee_documents (
          id, run_id, document_type, status, edit_mode, title, topic, owner_delegate_id,
          created_by_delegate_id, created_step_id, current_revision, visibility_scope,
          workflow_kind, created_at, updated_at
        ) VALUES (?, ?, 'position_paper', 'draft', 'editable', ?, 'Preventing an arms race in outer space', ?, ?, ?, 1, 'public', 'position_paper', ?, ?)
      `).run(docId, runId, title, d.id, d.id, stepId, t(10), t(20));

      store.db.prepare(`
        INSERT OR REPLACE INTO committee_document_revisions (
          id, document_id, revision, parent_revision, content_json, content_hash,
          settlement_cycle, committed_step_id, created_at
        ) VALUES (?, ?, 1, NULL, ?, ?, 1, ?, ?)
      `).run(`rev_${docId}_1`, docId, docJson, sha256(docJson), stepId, t(15));
    }

    // Enrich reasoning in preparation provider_messages
    const prepMsgs = store.db.prepare(`

      SELECT pm.id, s.delegate_id, pm.normalized_content, pm.activity_id
      FROM provider_messages pm
      LEFT JOIN agent_sessions s ON s.id=pm.session_id
      WHERE pm.run_id=? AND pm.role='assistant'
    `).all(runId) as Array<{ id: string; delegate_id: string | null; normalized_content: string; activity_id: string | null }>;

    for (const pm of prepMsgs) {
      const del = delegates.find(d => d.id === pm.delegate_id);
      const country = del?.country ?? 'Delegation';
      const thoughtBody = `1. Background Dossier Review: Analyzing First Committee precedents, Outer Space Treaty core obligations, and ${country}'s primary disarmament redlines.
2. Source Synthesis: Examining space tracking registries, collision warning telemetry, and debris mitigation standards.
3. Preparation Strategy: Consolidating facts into the national research bank and formulating working position paper operative text.`;

      const rawRes = JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: `<thought>\n${thoughtBody}\n</thought>\n\n${pm.normalized_content}`,
              reasoning_content: thoughtBody,
              reasoning: thoughtBody,
            },
          },
        ],
        reasoning: thoughtBody,
        _harness: { exposed_reasoning: thoughtBody },
        usage: { prompt_tokens: 850, completion_tokens: 310, total_tokens: 1160 },
      });

      store.db.prepare('UPDATE provider_messages SET normalized_content=?, raw_response_json=? WHERE id=?').run(`<thought>\n${thoughtBody}\n</thought>\n\n${pm.normalized_content}`, rawRes, pm.id);

      if (pm.activity_id) {
        const act = store.db.prepare("SELECT id FROM activities WHERE id=?").get(pm.activity_id) as { id: string } | undefined;
        if (act) {
          const rootNode = store.db.prepare("SELECT id FROM activity_trace_nodes WHERE activity_id=? AND parent_node_id IS NULL LIMIT 1").get(pm.activity_id) as { id: string } | undefined;
          const parentId = rootNode?.id ?? null;
          const maxOrd = store.db.prepare("SELECT COALESCE(MAX(ordinal), 0) as m FROM activity_trace_nodes WHERE activity_id=?").get(pm.activity_id) as { m: number };
          const nextOrd = maxOrd.m + 1;
          const rNodeId = `trn_${pm.activity_id}_reasoning_${hash24(pm.id)}`;
          store.db.prepare(`
            INSERT OR REPLACE INTO activity_trace_nodes (
              id, run_id, activity_id, parent_node_id, ordinal, revision, node_type, status,
              label, summary, input_ref_json, output_ref_json, metadata_json, started_at, completed_at
            ) VALUES (?, ?, ?, ?, ?, 1, 'reasoning', 'completed', 'Preparation Strategic Reasoning', ?, '{}', ?, '{"model": "deepseek-v4-flash", "tokens": 310}', ?, ?)
          `).run(
            rNodeId, runId, pm.activity_id, parentId, nextOrd,
            `Preparation and research assessment for ${country}`,
            JSON.stringify({ text: thoughtBody, reasoning: thoughtBody, analysis: thoughtBody }),
            t(10), t(15)
          );
        }
      }


    }
  });

  app.rebuildProjection(runId);

  const check = app.integrity(runId);
  console.log(`Preparation Run (${runId}) Integrity:`, check.ok ? 'PASS (100% Valid)' : 'FAIL', check.ok ? '' : check.checks);
  return runId;
}

async function main() {
  const confRunId = await populateConferenceRun();
  const prepRunId = await populatePreparationRun();

  console.log('\n========================================================================');
  console.log('MASTER SYNTHESIS COMPLETE!');
  console.log('========================================================================');
  console.log(`1. Conference Run ID (Full Proceedings, Documents, Substreams, Notes):`);
  console.log(`   -> ${confRunId}`);
  console.log(`2. Preparation Run ID (Active Preparation, Guidance, Drafts):`);
  console.log(`   -> ${prepRunId}`);
  console.log('\nDev UI: http://127.0.0.1:4311/');
  console.log('Select either run in the top selector to inspect every panel in full detail.');
  console.log('========================================================================\n');
}

main().catch(err => {
  console.error('Fatal generation error:', err);
  process.exit(1);
});
