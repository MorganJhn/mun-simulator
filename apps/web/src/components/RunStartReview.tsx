import { CalendarDays, FileText, Gauge, Gavel, Handshake, Play, Users } from 'lucide-react';
import type { DocumentTemplateView, DraftSettings, ScenarioSummary } from '../types.js';
import { CountryFlag } from './ui/country-flag.js';

type TemplateIds = Record<'position_paper' | 'working_paper' | 'draft_resolution', string>;

export type RunStartReviewProps = {
  scenario: ScenarioSummary;
  seed: string;
  mode: 'mock' | 'provider';
  mockProfile: 'happy_path' | 'no_action' | 'fault_injection';
  draft: DraftSettings;
  documentTemplates: DocumentTemplateView[];
  documentTemplateIds: TemplateIds;
  templateWarnings: string[];
};

const motionLabel: Record<ScenarioSummary['procedure']['allowedMotions'][number], string> = {
  moderated_caucus: 'Moderated caucus',
  unmoderated_caucus: 'Unmoderated caucus',
  consultation_of_whole: 'Consultation of the whole',
  present_draft_resolution: 'Draft presentation',
};

const documentLabel: Record<keyof TemplateIds, string> = {
  position_paper: 'Position paper',
  working_paper: 'Working paper',
  draft_resolution: 'Draft resolution',
};

export function RunStartReview({ scenario, seed, mode, mockProfile, draft, documentTemplates, documentTemplateIds, templateWarnings }: RunStartReviewProps) {
  return (
    <div className="run-start-review">
      <header className="run-start-review__hero">
        <span>Ready for preparation</span>
        <h2>{scenario.name}</h2>
        <strong>{scenario.committee}</strong>
        <p>{scenario.agenda}</p>
      </header>

      {templateWarnings.length ? <div className="run-start-review__warning" role="status">{templateWarnings.join(' ')}</div> : null}

      <section className="run-review-section" aria-labelledby="review-scenario">
        <h3 id="review-scenario"><CalendarDays size={15} />Scenario</h3>
        <dl className="run-review-facts">
          <div><dt>Knowledge cutoff</dt><dd>{scenario.knowledgeCutoff}</dd></div>
          <div><dt>Delegations</dt><dd>{scenario.delegates}</dd></div>
          <div><dt>Committee Sessions</dt><dd>{scenario.conferenceSchedule.sessions.length}</dd></div>
          <div><dt>Points of information</dt><dd>{scenario.procedure.allowPointsOfInformation ? 'Enabled' : 'Disabled'}</dd></div>
        </dl>
        <div className="run-review-roster" aria-label="Delegations">
          {scenario.delegations.map((country) => <span key={country}><CountryFlag country={country} size={18} /><b>{country}</b></span>)}
        </div>
      </section>

      <section className="run-review-section" aria-labelledby="review-timetable">
        <h3 id="review-timetable"><CalendarDays size={15} />Conference timetable</h3>
        <div className="run-review-documents">
          {scenario.conferenceSchedule.sessions.map((session,index)=><div key={session.id}><span>Session {index+1} · {session.blockLimit} blocks</span><strong>{session.title}</strong><small>{session.milestones.map(item=>item.title).join(' · ')||'No scheduled milestone'}</small></div>)}
        </div>
        <dl className="run-review-facts">
          <div><dt>Active DR cap</dt><dd>{scenario.draftResolutionPolicy.maxActiveDraftResolutions}</dd></div>
          <div><dt>Sponsors</dt><dd>{scenario.draftResolutionPolicy.minSponsors} minimum</dd></div>
          <div><dt>Signatories</dt><dd>{scenario.draftResolutionPolicy.minSignatories.mode==='absolute'?scenario.draftResolutionPolicy.minSignatories.count:`${scenario.draftResolutionPolicy.minSignatories.percentage}% of roster`}</dd></div>
          <div><dt>Clause minimum</dt><dd>{scenario.draftResolutionPolicy.requiredPreambulatoryClauses} preambulatory · {scenario.draftResolutionPolicy.requiredOperativeClauses} operative</dd></div>
        </dl>
      </section>

      <section className="run-review-section" aria-labelledby="review-procedure">
        <h3 id="review-procedure"><Gavel size={15} />Procedure</h3>
        <div className="run-review-tags">{scenario.procedure.allowedMotions.map((motion) => <span key={motion}>{motionLabel[motion]}</span>)}</div>
      </section>

      <section className="run-review-section" aria-labelledby="review-documents">
        <h3 id="review-documents"><FileText size={15} />Document templates</h3>
        <div className="run-review-documents">
          {(Object.keys(documentTemplateIds) as Array<keyof TemplateIds>).map((type) => {
            const template = documentTemplates.find((item) => item.id === documentTemplateIds[type]);
            return <div key={type}><span>{documentLabel[type]}</span><strong>{template?.name ?? 'Unavailable template'}</strong><small>{template ? `Version ${template.version}` : documentTemplateIds[type]}</small></div>;
          })}
        </div>
      </section>

      <section className="run-review-section" aria-labelledby="review-coordination">
        <h3 id="review-coordination"><Handshake size={15} />Delegate coordination</h3>
        <dl className="run-review-facts">
          <div><dt>Private notes</dt><dd>{draft.messaging.enabled ? `${draft.messaging.mode === 'round_robin' ? 'Rotating' : 'All delegates'} every ${draft.messaging.intervalTurns} turns` : 'Disabled'}</dd></div>
          <div><dt>Backroom diplomacy</dt><dd>{draft.diplomacy.enabled ? `${draft.diplomacy.delegatesPerRound} delegates every ${draft.diplomacy.intervalTurns} turns` : 'Disabled'}</dd></div>
        </dl>
      </section>

      <section className="run-review-section" aria-labelledby="review-budgets">
        <h3 id="review-budgets"><Gauge size={15} />Agent budgets</h3>
        <dl className="run-review-facts run-review-facts--three">
          <div><dt>Preparation</dt><dd>{draft.limits.preparationContinuations} continuations</dd></div>
          <div><dt>Source reads</dt><dd>{draft.limits.sourceReads}</dd></div>
          <div><dt>Research bank</dt><dd>{draft.limits.bankCodePoints.toLocaleString()} chars</dd></div>
          <div><dt>Notebook</dt><dd>{draft.limits.notebookCodePoints.toLocaleString()} chars</dd></div>
          <div><dt>Conference</dt><dd>{draft.limits.conferenceContinuations} continuations</dd></div>
          <div><dt>Speech rate</dt><dd>{draft.limits.speechRate} words/min</dd></div>
        </dl>
      </section>

      <section className="run-review-section run-review-section--execution" aria-labelledby="review-execution">
        <h3 id="review-execution"><Play size={15} />Execution</h3>
        <dl className="run-review-facts">
          <div><dt>Mode</dt><dd>{mode === 'provider' ? 'Live provider' : 'Deterministic mock'}</dd></div>
          <div><dt>{mode === 'provider' ? 'Model' : 'Mock profile'}</dt><dd>{mode === 'provider' ? draft.provider.model : mockProfile.replaceAll('_', ' ')}</dd></div>
          <div className="run-review-facts__wide"><dt>Effective seed</dt><dd><code>{seed}</code></dd></div>
        </dl>
        <p><Users size={14} />Starting creates the immutable scenario and template snapshots, then opens delegate preparation.</p>
      </section>
    </div>
  );
}
