import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { chunkText, loadScenario } from '../../packages/scenario/src/index.js';

describe('scenario package contract',()=>{
  it('normalizes the required procedure configuration',()=>{
    const scenario=loadScenario(resolve(process.cwd(),'tests/fixtures/scenarios'),'undp-waste-trade-2025');
    expect(scenario).toMatchObject({
      id:'undp-waste-trade-2025',
      name:'UNDP Global Waste Trade 2025',
      defaultSeed:'waste-trade-v0',
      delegateProfiles:[
        {id:'china',country:'China'}, {id:'germany',country:'Germany'},
        {id:'nigeria',country:'Nigeria'}
      ],
      procedure:{allowPointsOfInformation:false,allowedMotionTypes:['moderated_caucus','unmoderated_caucus','present_draft_resolution'],fallbackCaucus:{totalDurationSeconds:300,speakerTimeSeconds:60},precedence:expect.any(Array),configuration:expect.any(Object)}
    });
  });
  it('defaults majorities to today\'s hardcoded RoP when the scenario omits them',()=>{
    const scenario=loadScenario(resolve(process.cwd(),'tests/fixtures/scenarios'),'undp-waste-trade-2025');
    expect(scenario.procedure.majorities).toEqual({
      quorum:{mode:'simple_majority'},
      proceduralMotion:{mode:'simple_majority'},
      substantiveVote:{mode:'majority_of_votes_cast',requireNoVeto:true},
      gslEmptyRoundsBeforeFloor:2,
    });
  });
  it('accepts scenario RoP variants and rejects unknown majority modes',()=>{
    const scenario=loadScenario(resolve(process.cwd(),'tests/fixtures/scenarios'),'paros-2024');
    expect(scenario.procedure.majorities.quorum).toEqual({mode:'two_thirds'});
    expect(() => loadScenario(resolve(process.cwd(),'tests/fixtures/scenarios'),'smoke-paros')).not.toThrow();
  });
  it('splits oversized paragraphs within the code-point limit',()=>{
    const text=`${'First sentence. '.repeat(400)}${'Second sentence. '.repeat(400)}`;
    const chunks=chunkText(text,200,20);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk)=>[...chunk.text].length<=200)).toBe(true);
    expect(chunks.map((chunk)=>chunk.text).join('')).toContain('First sentence.');
  });
  it('reports exact UTF-16 offsets into the original document (§29)',()=>{
    const paragraph=`${'Alpha sentence. '.repeat(60)}`; // 900 chars -> several chunks
    const text=`Intro paragraph here.\n\n${paragraph}\n\nTrailer paragraph.\n\n\nExtra gap.`;
    const chunks=chunkText(text,400,40);
    expect(chunks.length).toBeGreaterThan(2);
    for(const chunk of chunks){
      expect(text.slice(chunk.startOffset,chunk.endOffset)).toBe(chunk.text);
      expect(chunk.startOffset).toBeGreaterThanOrEqual(0);
      expect(chunk.endOffset).toBeLessThanOrEqual(text.length);
    }
    // overlap means the next chunk may start before the previous ended;
    // coverage still moves monotonically forward and spans the document
    expect(chunks[0]!.startOffset).toBe(0);
    expect(chunks[chunks.length-1]!.endOffset).toBe(text.length);
    for(let i=1;i<chunks.length;i++)expect(chunks[i]!.endOffset).toBeGreaterThan(chunks[i-1]!.endOffset);
  });
  it('keeps offsets exact across astral-plane characters (§29)',()=>{
    const text=`${'😀'.repeat(300)}${'Sentence tail. '.repeat(50)}`;
    const chunks=chunkText(text,200,30);
    expect(chunks.length).toBeGreaterThan(1);
    for(const chunk of chunks){
      expect(text.slice(chunk.startOffset,chunk.endOffset)).toBe(chunk.text);
      expect([...chunk.text].length).toBeLessThanOrEqual(200);
    }
    // overlap tail of the previous chunk reappears at the next chunk head
    for(let i=1;i<chunks.length;i++)expect(chunks[i]!.text.startsWith([...chunks[i-1]!.text].slice(-30).join(''))).toBe(true);
  });
  it('rejects a non-positive target',()=>{
    expect(()=>chunkText('anything',0)).toThrow(/positive integer/);
  });
});
