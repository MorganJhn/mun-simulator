import { useMemo, useState, type ReactNode } from 'react';
import { ArrowRight, Check, GitBranch, LockKeyhole, RotateCcw } from 'lucide-react';
import type { Run } from '../../types.js';
import type { CommitteeDocumentView } from '../../types.js';
import { apiRequest } from '../../api/client.js';
import { useJourney, useJourneyNode, type Journey } from '../../api/journey-queries.js';
import { queryClient } from '../../query.js';
import { runKeys } from '../../api/query-keys.js';
import { Button } from '../ui/button.js';

type Branch = Journey['branches'][0];
type Session = Journey['sessions'][0];

export function JourneySurface({run,documents,onLoadState}:{run:Run|undefined;documents:CommitteeDocumentView[];onLoadState:(stepSeq:number)=>void}) {
  const journey=useJourney(run?.id);
  const [selected,setSelected]=useState<string|undefined>();
  const [voting,setVoting]=useState<string[]>([]);
  const [pending,setPending]=useState<string>();
  const [error,setError]=useState<string>();
  const data=journey.data;
  const selectedCheckpoint=useMemo(()=>data?.checkpoints.find(item=>item.id===selected),[data,selected]);
  const selectedSession=useMemo(()=>{
    if(!data) return undefined;
    const direct=data.sessions.find(item=>item.id===selected);
    if(direct) return direct;
    const viaCheckpoint=data.checkpoints.find(item=>item.id===selected);
    return data.sessions.find(item=>item.id===viaCheckpoint?.scheduledSessionInstanceId);
  },[data,selected]);
  const node=useJourneyNode(run?.id,selectedCheckpoint?.id);
  const mutate=async(kind:'continue'|'complete'|'rollback'|'voting-slate',extra:Record<string,unknown>={})=>{if(!run||!data?.activeBranchId)return;const commandId=`journey_${crypto.randomUUID()}`;setPending(kind);setError(undefined);try{// §stale-guard: the guard fields must describe the server's CURRENT
  // committed state — re-fetch run + journey at click time instead of
  // trusting render-time props (a rollback/continue just before this click
  // changes activeBranchId and would 409 as stale_command).
  const [freshRun,freshJourney]=await Promise.all([queryClient.fetchQuery({queryKey:runKeys.run(run.id),queryFn:()=>apiRequest<Run>(`/api/v1/runs/${run.id}`)}),queryClient.fetchQuery({queryKey:['journey',run.id],queryFn:()=>apiRequest<Journey>(`/api/v1/runs/${run.id}/journey`)})] as const);
  await apiRequest(`/api/v1/runs/${run.id}/journey/${kind}`,{method:'POST',headers:{'Idempotency-Key':commandId},body:JSON.stringify({commandId,expectedStepSeq:freshRun.stepSeq,expectedPhase:freshRun.phase,expectedActiveBranchId:freshJourney.activeBranchId,expectedScheduledSessionInstanceId:freshJourney.scheduledSession?.instanceId??null,...extra})});if(kind==='continue'||kind==='voting-slate'){const controlId=`journey_control_${crypto.randomUUID()}`;await apiRequest(`/api/v2/runs/${run.id}/control`,{method:'POST',headers:{'Idempotency-Key':controlId},body:JSON.stringify({action:'start_auto',executionMode:'continuous'})});}await Promise.all([queryClient.invalidateQueries({queryKey:['journey',run.id]}),queryClient.invalidateQueries({queryKey:runKeys.run(run.id)}),queryClient.invalidateQueries({queryKey:runKeys.all})]);}catch(value){setError(value instanceof Error?value.message:'Journey command failed.');}finally{setPending(undefined);}};
  const tree=useMemo(()=>{
    if(!data) return null;
    const branchById=new Map(data.branches.map(b=>[b.id,b]));
    const ordinalOf=(id:string)=>branchById.get(id)?.ordinal ?? 0;
    const children=new Map<string,Branch[]>();
    const roots:Branch[]=[];
    for(const b of data.branches){if(b.parent_branch_id&&branchById.has(b.parent_branch_id)){const list=children.get(b.parent_branch_id)??[];list.push(b);children.set(b.parent_branch_id,list);}else roots.push(b);}
    for(const list of children.values()) list.sort((a,b)=>a.ordinal-b.ordinal);
    roots.sort((a,b)=>a.ordinal-b.ordinal);
    // Committee Session X.Y: sessions sharing one ordinal across branches get
    // a suffix in branch order (rollback of comses 1 → new comses 1 becomes
    // 1.2, the original 1.1). Solo ordinals stay plain.
    const holdersByOrdinal=new Map<number,string[]>();
    for(const s of data.sessions){const list=holdersByOrdinal.get(s.ordinal)??[];if(!list.includes(s.branchId))list.push(s.branchId);holdersByOrdinal.set(s.ordinal,list);}
    for(const list of holdersByOrdinal.values()) list.sort((a,b)=>ordinalOf(a)-ordinalOf(b));
    const sessionName=(s:Session)=>{const holders=holdersByOrdinal.get(s.ordinal)??[];const suffix=holders.length>1?`.${holders.indexOf(s.branchId)+1}`:'';return `Committee Session ${s.ordinal}${suffix}`;};
    // Active lineage (active branch + ancestors): only these nodes have
    // step-addressable state for Load State.
    const lineage=new Set<string>();
    let cursor:string|null=data.activeBranchId;
    while(cursor&&!lineage.has(cursor)){lineage.add(cursor);cursor=branchById.get(cursor)?.parent_branch_id ?? null;}
    return {branchById,children,roots,sessionName,lineage};
  },[data]);
  if(journey.isLoading)return <div className="journey-state"><i/><i/><i/></div>;
  if(journey.isError||!data||!tree)return <div className="journey-empty"><GitBranch size={22}/><strong>Journey unavailable</strong><p>The run timeline could not be loaded.</p><Button variant="outline" onClick={()=>void journey.refetch()}>Retry</Button></div>;
  const activeSessionInstanceId=data.scheduledSession?.instanceId ?? null;
  const forkLabel=(branch:Branch)=>{const edge=branch.parent_branch_id?{parentId:branch.parent_branch_id,forkId:branch.fork_checkpoint_id}:null;if(!edge)return null;const forkCheckpoint=edge.forkId?data.checkpoints.find(c=>c.id===edge.forkId):undefined;const forkSession=forkCheckpoint?.scheduledSessionInstanceId?data.sessions.find(s=>s.id===forkCheckpoint.scheduledSessionInstanceId):undefined;return <span className="journey-lane__fork">forked from T{tree.branchById.get(edge.parentId)?.ordinal ?? '?'}<i/>{forkSession?tree.sessionName(forkSession):'Preparation Phase'}</span>;};
  const loadStep=selectedCheckpoint?.stepSeq ?? (selectedSession?data.checkpoints.find(c=>c.scheduledSessionInstanceId===selectedSession.id)?.stepSeq:undefined);
  const loadBranchId=selectedCheckpoint?.branchId ?? selectedSession?.branchId;
  const canLoad=loadStep!==undefined&&loadBranchId!==undefined&&tree.lineage.has(loadBranchId);
  const renderBranch=(branch:Branch,depth:number):ReactNode=>{
    const isActive=branch.id===data.activeBranchId;
    const cps=data.checkpoints.filter(c=>c.branchId===branch.id).sort((a,b)=>a.stepSeq-b.stepSeq);
    const sess=data.sessions.filter(s=>s.branchId===branch.id).sort((a,b)=>a.ordinal-b.ordinal);
    return <div key={branch.id} style={depth>0?{marginLeft:depth*26}:undefined}>
      <div className={`journey-lane${isActive?' is-active':''}`} data-branch={branch.id} data-status={branch.status} role="listitem">
        <div className="journey-lane__header">
          <span className="journey-lane__badge"><GitBranch size={12}/>{isActive?'Active':'Preserved'} · Timeline {branch.ordinal}</span>
          {forkLabel(branch)}
        </div>
        <div className="journey-lane__nodes">
          {cps.filter(c=>c.kind==='preparation').map(cp=>(
            <button key={cp.id} type="button" className={`journey-node journey-node--checkpoint${data.activeCheckpointId===cp.id?' is-active':''}${selected===cp.id?' is-selected':''}`} onClick={()=>setSelected(cp.id)}><span><Check size={13}/></span><small>Phase</small><strong>Preparation Phase</strong></button>
          ))}
          {sess.map(session=>{
            const checkpoint=data.checkpoints.find(item=>item.scheduledSessionInstanceId===session.id);
            const selectedId=checkpoint?.id??session.id;
            return <div className="journey-link" key={session.id}><i/><button type="button" className={`journey-node journey-node--${session.status}${session.id===activeSessionInstanceId?' is-active':''}${selected===selectedId?' is-selected':''}${isActive?'':' is-inactive'}`} onClick={()=>setSelected(selectedId)}><span>{String(session.ordinal).padStart(2,'0')}</span><small>{session.title}</small><strong>{tree.sessionName(session)}</strong><em>{session.blocksCompleted}/{session.blockLimit} blocks</em></button></div>;
          })}
          {isActive&&cps.length===0&&sess.length===0&&<div className="journey-link"><i/><button type="button" className={`journey-node journey-node--checkpoint${selected===branch.id?' is-selected':''}`} onClick={()=>setSelected(branch.id)}><span><Check size={13}/></span><small>Phase</small><strong>Fresh timeline</strong></button></div>}
        </div>
      </div>
      {(tree.children.get(branch.id)??[]).map(child=>renderBranch(child,depth+1))}
    </div>;
  };
  const approved=documents.filter(item=>item.documentType==='draft_resolution'&&item.status==='approved');
  return <section className="journey-surface">
    <header><div><span>One conference · branching timelines</span><h1>Conference journey</h1><p>Completed phase boundaries are rollback points. Child timelines nest under their fork point. Inactive lanes are preserved history.</p></div><div className="journey-surface__status"><b>{data.phase.replaceAll('_',' ')}</b><span>{data.status}</span><em>Branch {tree.branchById.get(data.activeBranchId ?? '')?.ordinal ?? 1} · {data.branches.filter(b=>b.parent_branch_id!==null).length} fork{data.branches.filter(b=>b.parent_branch_id!==null).length===1?'':'s'}</em></div></header>
    <div className="journey-lanes" role="list" aria-label="Conference timeline">
      {tree.roots.map(root=>renderBranch(root,0))}
    </div>
    <div className="journey-detail">
      <div className="journey-detail__copy">{selectedSession?<><span>{tree.sessionName(selectedSession)}</span><h2>{selectedSession.title}</h2><p>{selectedSession.status==='complete'?'This phase is immutable and available for rollback inspection.':`${selectedSession.blocksCompleted} of ${selectedSession.blockLimit} proceeding blocks are complete.`}</p>{canLoad?<p><Button variant="outline" onClick={()=>loadStep!==undefined&&onLoadState(loadStep)}>Load State</Button></p>:null}</>:selectedCheckpoint?<><span>Rollback checkpoint</span><h2>{selectedCheckpoint.kind==='preparation'?'Preparation Phase':'Completed Committee Session'}</h2><p>{node.data?.summary?.narrative??'Rollback creates another timeline. The current outcome history remains preserved and read-only.'}</p>{node.data?.milestones?.length?<ul>{node.data.milestones.map(item=><li key={item.milestoneId}><b>{String(item.facts.title??item.milestoneId)}</b><small>{item.status.replaceAll('_',' ')}</small></li>)}</ul>:null}{node.data?.substantiveBallots?.map(ballot=><p key={ballot.id}><b>{ballot.documentId}</b> · {ballot.yesCount} yes / {ballot.noCount} no / {ballot.abstainCount} abstain · {ballot.passed?'adopted':'defeated'}</p>)}{node.data?.delegateMetrics?.length?<ul>{node.data.delegateMetrics.map(item=><li key={item.delegateId}><b>{String(item.metrics.country??item.delegateId)}</b><small>{String(item.metrics.speeches??0)} speeches</small></li>)}</ul>:null}<p><Button variant="outline" icon={<RotateCcw size={13}/>} loading={pending==='rollback'} onClick={()=>void mutate('rollback',{checkpointId:selectedCheckpoint.id})}>Create timeline from here</Button></p>{canLoad?<p><Button variant="outline" onClick={()=>loadStep!==undefined&&onLoadState(loadStep)}>Load State</Button></p>:null}</>:<><span>Journey inspector</span><h2>Select a phase</h2><p>Inspect objectives, deadlines, outcomes, and rollback boundaries.</p></>}</div>
      <aside><span>Boundary action</span>{run?.phase==='run_complete'?<><h3>Conference complete</h3><p>This timeline is closed. Its checkpoints and outcomes remain available for inspection.</p></>:data.holdReason==='awaiting_voting_slate'?<><h3>Select the voting slate</h3><p>Only approved draft resolutions are eligible.</p>{approved.map(document=><label key={document.id}><input type="checkbox" checked={voting.includes(document.id)} onChange={(event)=>setVoting(current=>event.target.checked?[...current,document.id]:current.filter(id=>id!==document.id))}/><span>{document.id}</span></label>)}<Button disabled={!voting.length} loading={pending==='voting-slate'} icon={<LockKeyhole size={13}/>} onClick={()=>void mutate('voting-slate',{documentIds:voting})}>Lock slate</Button></>:run?.phase==='session_hold'?<><h3>{data.future.length?'Open the next session':'Complete the conference'}</h3><p>{data.future.length?'Fresh delegate conversations will start with bounded active-lineage recall.':'No scheduled Committee Sessions remain.'}</p><Button loading={pending==='continue'||pending==='complete'} icon={<ArrowRight size={13}/>} onClick={()=>void mutate(data.future.length?'continue':'complete')}>{data.future.length?'Continue to next session':'Complete conference'}</Button></>:<><h3>Session in progress</h3><p>The next checkpoint is created automatically at the configured block limit.</p></>}{error?<div className="journey-error">{error}</div>:null}</aside>
    </div>
  </section>;
}
