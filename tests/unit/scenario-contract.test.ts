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
  it('splits oversized paragraphs within the code-point limit',()=>{
    const text=`${'First sentence. '.repeat(400)}${'Second sentence. '.repeat(400)}`;
    const chunks=chunkText(text,200,20);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk)=>[...chunk.text].length<=200)).toBe(true);
    expect(chunks.map((chunk)=>chunk.text).join('')).toContain('First sentence.');
  });
});
