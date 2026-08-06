import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';
import { chunkText, loadScenario } from '../../packages/scenario/src/index.js';

describe('scenario package contract',()=>{
  it('normalizes the required procedure configuration',()=>{
    const scenario=loadScenario(resolve(process.cwd(),'scenarios'),'paros-2024');
    expect(scenario).toMatchObject({
      id:'paros-2024',
      name:'PAROS 2024',
      defaultSeed:'paros-v0',
      delegateProfiles:[
        {id:'china',country:'China'}, {id:'france',country:'France'},
        {id:'india',country:'India'}, {id:'russia',country:'Russia'},
        {id:'united-states',country:'United States'}
      ],
      procedure:{allowPointsOfInformation:false,allowedMotionTypes:['moderated_caucus'],fallbackCaucus:{totalDurationSeconds:300,speakerTimeSeconds:60},precedence:expect.any(Array),configuration:expect.any(Object)}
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
