import { useMemo, useState } from 'react';
import { ArrowRight, Check, GitBranch, LockKeyhole, RotateCcw } from 'lucide-react';
import type { Run } from '../../types.js';
import type { CommitteeDocumentView } from '../../types.js';
import { apiRequest } from '../../api/client.js';
import { useJourney, useJourneyNode, type Journey } from '../../api/journey-queries.js';
import { queryClient } from '../../query.js';
import { runKeys } from '../../api/query-keys.js';
import { Button } from '../ui/button.js';

export function JourneySurface({run,documents}:{run:Run|undefined;documents:CommitteeDocumentView[]}) {
  const journey=useJourney(run?.id);
  const [selected,setSelected]=useState<string|undefined>();
  const [voting,setVoting]=useState<string[]>([]);
  const [pending,setPending]=useState<string>();
  const [error,setError]=useState<string>();
  const data=journey.data;
  const selectedSession=useMemo(()=>data?.sessions.find(item=>item.id===selected),[data,selected]);
  const selectedFuture=useMemo(()=>data?.future.find(item=>item.definitionId===selected),[data,selected]);
  const selectedCheckpoint=useMemo(()=>data?.checkpoints.find(item=>item.id===selected),[data,selected]);
  const node=useJourneyNode(run?.id,selectedCheckpoint?.id);
  const mutate=async(kind:'continue'|'complete'|'rollback'|'voting-slate',extra:Record<string,unknown>={})=>{if(!run||!data?.activeBranchId)return;const commandId=`journey_${crypto.randomUUID()}`;setPending(kind);setError(undefined);try{// §stale-guard: the guard fields must describe the server's CURRENT
  // committed state — re-fetch run + journey at click time instead of
  // trusting render-time props (a rollback/continue just before this click
  // changes activeBranchId and would 409 as stale_command).
  const [freshRun,freshJourney]=await Promise.all([queryClient.fetchQuery({queryKey:runKeys.run(run.id),queryFn:()=>apiRequest<Run>(`/api/v1/runs/${run.id}`)}),queryClient.fetchQuery({queryKey:['journey',run.id],queryFn:()=>apiRequest<Journey>(`/api/v1/runs/${run.id}/journey`)})] as const);
  await apiRequest(`/api/v1/runs/${run.id}/journey/${kind}`,{method:'POST',headers:{'Idempotency-Key':commandId},body:JSON.stringify({commandId,expectedStepSeq:freshRun.stepSeq,expectedPhase:freshRun.phase,expectedActiveBranchId:freshJourney.activeBranchId,expectedScheduledSessionInstanceId:freshJourney.scheduledSession?.instanceId??null,...extra})});if(kind==='continue'||kind==='voting-slate'){const controlId=`journey_control_${crypto.randomUUID()}`;await apiRequest(`/api/v2/runs/${run.id}/control`,{method:'POST',headers:{'Idempotency-Key':controlId},body:JSON.stringify({action:'start_auto',executionMode:'continuous'})});}await Promise.all([queryClient.invalidateQueries({queryKey:['journey',run.id]}),queryClient.invalidateQueries({queryKey:runKeys.run(run.id)}),queryClient.invalidateQueries({queryKey:runKeys.all})]);}catch(value){setError(value instanceof Error?value.message:'Journey command failed.');}finally{setPending(undefined);}};
  if(journey.isLoading)return <div className="journey-state"><i/><i/><i/></div>;
  if(journey.isError||!data)return <div className="journey-empty"><GitBranch size={22}/><strong>Journey unavailable</strong><p>The run timeline could not be loaded.</p><Button variant="outline" onClick={()=>void journey.refetch()}>Retry</Button></div>;
  const branchesSorted = useMemo(()=>[...data.branches].sort((a,b)=>a.ordinal - b.ordinal),[data.branches]);
  const lanes = useMemo(()=>{
    const map = new Map<string, {branch: (typeof branchesSorted)[0], cps: typeof data.checkpoints, sess: typeof data.sessions}>();
    for (const b of branchesSorted) {
      const cps = data.checkpoints.filter(c=>c.branchId===b.id).sort((a:any,b:any)=>a.stepSeq - b.stepSeq);
      const sess = data.sessions.filter(s=>s.branchId===b.id).sort((a:any,b:any)=>a.ordinal - b.ordinal);
      map.set(b.id, {branch: b, cps, sess});
    }
    return map;
  },[branchesSorted, data.checkpoints, data.sessions]);
  const edges = useMemo(()=> data.branches.filter(b=>b.parent_branch_id!==null).map(b=>({
    id: b.id,
    parentId: b.parent_branch_id as string,
    forkId: b.fork_checkpoint_id as string | null,
    childBranch: b,
    parentBranch: data.branches.find(x=>x.id===b.parent_branch_id),
  })),[data.branches]);
  const approved=documents.filter(item=>item.documentType==='draft_resolution'&&item.status==='approved');
  return <section className="journey-surface">
    <header><div><span>One conference · branching timelines</span><h1>Conference journey</h1><p>Completed phase boundaries are rollback points. Dashed nodes are the timetable ahead. Inactive lanes are preserved history.</p></div><div className="journey-surface__status"><b>{data.phase.replaceAll('_',' ')}</b><span>{data.status}</span><em>Branch {branchesSorted.find(b=>b.id===data.activeBranchId)?.ordinal ?? 1} · {edges.length} fork{edges.length===1?'':'s'}</em></div></header>
    <div className="journey-lanes" role="list" aria-label="Conference timeline">
      {branchesSorted.map(branch=>{
        const lane = lanes.get(branch.id)!;
        const isActive = branch.id===data.activeBranchId;
        const edge = edges.find(e=>e.id===branch.id);
        const forkCheckpoint = edge?.forkId ? data.checkpoints.find(c=>c.id===edge.forkId) : null;
        return <div key={branch.id} className={`journey-lane${isActive?' is-active':''}`} data-branch={branch.id} data-status={branch.status} role="listitem">
          <div className="journey-lane__header">
            <span className="journey-lane__badge"><GitBranch size={12}/>{isActive?'Active':'Preserved'} · Timeline {branch.ordinal}</span>
            {edge && <span className="journey-lane__fork">forked from T{edge.parentBranch?.ordinal ?? '?'}<i/>{forkCheckpoint ? (forkCheckpoint.kind==='preparation' ? 'Preparation' : `Session ${data.sessions.find(s=>s.id===forkCheckpoint.scheduledSessionInstanceId)?.ordinal ?? '?'}`) : 'root'}</span>}
            {edge && <i className="journey-lane__edge" aria-hidden />}
          </div>
          <div className="journey-lane__nodes">
            {lane.cps.filter(c=>c.kind==='preparation').map(cp=>(
              <button key={cp.id} type="button" className={`journey-node journey-node--checkpoint${data.activeCheckpointId===cp.id?' is-active':''}${selected===cp.id?' is-selected':''}`} onClick={()=>setSelected(cp.id)}><span><Check size={13}/></span><small>Preparation</small><strong>Delegate readiness</strong></button>
            ))}
            {lane.sess.map(session=>{
              const checkpoint=data.checkpoints.find(item=>item.scheduledSessionInstanceId===session.id);
              const selectedId=checkpoint?.id??session.id;
              const isFuture = false;
              return <div className="journey-link" key={session.id}><i/><button type="button" className={`journey-node journey-node--${session.status}${selected===selectedId?' is-selected':''}${isActive?'':' is-inactive'}`} onClick={()=>setSelected(selectedId)}><span>{String(session.ordinal).padStart(2,'0')}</span><small>Committee Session</small><strong>{session.title}</strong><em>{session.blocksCompleted}/{session.blockLimit} blocks</em></button></div>
            })}
            {isActive && lane.cps.length===0 && lane.sess.length===0 && <div className="journey-link"><i/><button type="button" className={`journey-node journey-node--checkpoint${selected===branch.id?' is-selected':''}`} onClick={()=>setSelected(branch.id)}><span><Check size={13}/></span><small>Preparation</small><strong>Fresh timeline</strong></button></div>}
            {isActive && data.future.map(session=><div className="journey-link is-future" key={session.definitionId}><i/><button type="button" className={`journey-node journey-node--future${selected===session.definitionId?' is-selected':''}`} onClick={()=>setSelected(session.definitionId)}><span>{String(session.ordinal).padStart(2,'0')}</span><small>Scheduled</small><strong>{session.title}</strong><em>{session.blockLimit} blocks</em></button></div>)}
          </div>
        </div>
      })}
    </div>
    <div className="journey-detail">
      <div className="journey-detail__copy">{selectedSession?<><span>Committee Session {selectedSession.ordinal}</span><h2>{selectedSession.title}</h2><p>{selectedSession.status==='complete'?'This phase is immutable and available for rollback inspection.':`${selectedSession.blocksCompleted} of ${selectedSession.blockLimit} proceeding blocks are complete.`}</p></>:selectedFuture?<><span>Future timetable</span><h2>{selectedFuture.title}</h2><p>{selectedFuture.objectives.join(' ')}</p><ul>{selectedFuture.milestones.map(item=><li key={item.id}><b>{item.title}</b><small>{item.guidance||item.anchor.kind.replaceAll('_',' ')}</small></li>)}</ul></>:selectedCheckpoint?<><span>Rollback checkpoint</span><h2>{selectedCheckpoint.kind==='preparation'?'Completed preparation':`Completed Committee Session`}</h2><p>{node.data?.summary?.narrative??'Rollback creates another timeline. The current outcome history remains preserved and read-only.'}</p>{node.data?.milestones?.length?<ul>{node.data.milestones.map(item=><li key={item.milestoneId}><b>{String(item.facts.title??item.milestoneId)}</b><small>{item.status.replaceAll('_',' ')}</small></li>)}</ul>:null}{node.data?.substantiveBallots?.map(ballot=><p key={ballot.id}><b>{ballot.documentId}</b> · {ballot.yesCount} yes / {ballot.noCount} no / {ballot.abstainCount} abstain · {ballot.passed?'adopted':'defeated'}</p>)}{node.data?.delegateMetrics?.length?<ul>{node.data.delegateMetrics.map(item=><li key={item.delegateId}><b>{String(item.metrics.country??item.delegateId)}</b><small>{String(item.metrics.speeches??0)} speeches</small></li>)}</ul>:null}<Button variant="outline" icon={<RotateCcw size={13}/>} loading={pending==='rollback'} onClick={()=>void mutate('rollback',{checkpointId:selectedCheckpoint.id})}>Create timeline from here</Button></>:<><span>Journey inspector</span><h2>Select a phase</h2><p>Inspect objectives, deadlines, outcomes, and rollback boundaries.</p></>}</div>
      <aside><span>Boundary action</span>{run?.phase==='run_complete'?<><h3>Conference complete</h3><p>This timeline is closed. Its checkpoints and outcomes remain available for inspection.</p></>:data.holdReason==='awaiting_voting_slate'?<><h3>Select the voting slate</h3><p>Only approved draft resolutions are eligible.</p>{approved.map(document=><label key={document.id}><input type="checkbox" checked={voting.includes(document.id)} onChange={(event)=>setVoting(current=>event.target.checked?[...current,document.id]:current.filter(id=>id!==document.id))}/><span>{document.id}</span></label>)}<Button disabled={!voting.length} loading={pending==='voting-slate'} icon={<LockKeyhole size={13}/>} onClick={()=>void mutate('voting-slate',{documentIds:voting})}>Lock slate</Button></>:run?.phase==='session_hold'?<><h3>{data.future.length?'Open the next session':'Complete the conference'}</h3><p>{data.future.length?'Fresh delegate conversations will start with bounded active-lineage recall.':'No scheduled Committee Sessions remain.'}</p><Button loading={pending==='continue'||pending==='complete'} icon={<ArrowRight size={13}/>} onClick={()=>void mutate(data.future.length?'continue':'complete')}>{data.future.length?'Continue to next session':'Complete conference'}</Button></>:<><h3>Session in progress</h3><p>The next checkpoint is created automatically at the configured block limit.</p></>}{error?<div className="journey-error">{error}</div>:null}</aside>
    </div>
  </section>;
}
