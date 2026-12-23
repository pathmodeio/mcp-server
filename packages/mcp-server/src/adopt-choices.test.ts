import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAdopt } from './adopt';
import { readIntentFile } from './local-reader';
import { pushSpec } from './push-spec';
const state=vi.hoisted(()=>({committed:false, loseResponse:false, omitted:false, enabled:true, completes:[] as unknown[], choices:[] as unknown[], fail:vi.fn()}));
const ID='11111111-1111-4111-8111-111111111111';
const remote=()=>({id:ID,specVersion:'after',specAuthority:'repo',repoChoiceReviewVersion:1,origin:'agent',authorization:'pending',title:'Cancel plan',objective:'Stop renewal',outcomes:[],constraints:[],edgeCases:[],context:{briefChoices:state.choices}});
vi.mock('./api-client',()=>({
 loadConfig:()=>({apiKey:'pm_live_existing',apiUrl:'https://pathmode.test',workspaceId:'workspace'}),
 PathmodeClient:class {
  getWorkspace=async()=>({capabilities:state.enabled?{repoChoiceReview:1}:{}});
  failRepoOnboarding=state.fail;
  completeRepoOnboarding=async (_session:string,_intent:string,proposals:unknown[])=>{
   state.completes.push(proposals); state.committed=true;
   if(state.loseResponse){state.loseResponse=false;throw new Error('Response lost after commit');}
   return {adoptedIntent:{...remote(),...(state.omitted?{context:{briefChoices:[]}}:{})}};
  } } }));
vi.mock('./project-config',()=>({saveProjectConnection:vi.fn(),ensureProjectMcpConfig:vi.fn(),storedOriginCredentials:vi.fn(()=>[])}));
vi.mock('./push-spec',()=>({pushSpec:vi.fn(async input=>{
 input.onIdentitySettled({canonicalId:ID,specVersion:'before',sourceUrl:'https://pathmode.test/intent/'+ID,origin:'agent',authorization:'pending'});
 return {ok:true,canonicalId:ID,specVersion:'before',sourceUrl:'https://pathmode.test/intent/'+ID,didNotTravel:[]};
})}));
let dir:string;
let localClaim:string;
const argv=['node','pathmode','adopt',`pm_adopt_${'a'.repeat(32)}`,'--api-url=https://pathmode.test'];
const implementationContext = 'Call the worker:\n\n  ```ts\n  runCleanup(candidates, now);\n  ```';
const body='# Cancel plan\n\n## Objective\nStop renewal\n\n## Implementation Context\n' + implementationContext + '\n';
beforeEach(()=>{
 vi.clearAllMocks(); state.committed=false;state.loseResponse=false;state.omitted=false;state.enabled=true;state.completes=[];
 dir=fs.mkdtempSync(path.join(os.tmpdir(),'pathmode-adopt-choices-'));
 vi.spyOn(process,'cwd').mockReturnValue(dir);
 vi.spyOn(console,'log').mockImplementation(()=>{});vi.spyOn(process.stdout,'write').mockReturnValue(true);
 localClaim=randomUUID();
 const choice={id:'timing',state:'open',question:'When does access end?',recommendation:'Period end',alternative:'Now',reason:'Paid access',cost:'Wait',reopenTrigger:'Policy changes',claims:[{id:localClaim,field:'outcome',text:'Keep paid access'}]};
 state.choices=[{...choice,claims:[{...choice.claims[0],id:randomUUID()}]}];
 fs.writeFileSync(path.join(dir,'intent.md'),`---\nid: "${ID}"\nversion: 1\nproductChoices: ${JSON.stringify([choice])}\n---\n${body}`);
 vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({reusedCredential:true,apiKey:null,apiUrl:'https://pathmode.test',sessionId:'session',workspaceId:'workspace',workspaceName:'Workspace',productId:'product',productName:'Product',...(state.committed?{adoptedIntentId:ID}:{})}))));
});
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();fs.rmSync(dir,{recursive:true,force:true});});
describe('adoption carries open choices',()=>{
 it('passes proposals only at completion and mirrors server claim IDs without changing the body',async()=>{
  await runAdopt(argv);
  expect(vi.mocked(pushSpec).mock.calls[0][0].payload).not.toHaveProperty('productChoices');
  expect(vi.mocked(pushSpec).mock.calls[0][0].implementationContext).toBe(implementationContext);
  expect((state.completes[0] as object[])[0]).not.toHaveProperty('state');
  expect(JSON.stringify(state.completes)).not.toContain(localClaim);
  expect(readIntentFile(path.join(dir,'intent.md'))?.context?.briefChoices).toEqual(state.choices);
  const text=fs.readFileSync(path.join(dir,'intent.md'),'utf8');
  expect(text.endsWith(body)).toBe(true);expect(text).toContain('blocked by 1 unresolved product choice');
  expect(text).toContain('authorization: "pending"');
 });
 it('repairs a lost completion response without repushing a stale body or reminting choices',async()=>{
  state.loseResponse=true;
  await expect(runAdopt(argv)).rejects.toThrow('Response lost');
  expect(fs.readFileSync(path.join(dir,'intent.md'),'utf8')).toContain(localClaim);
  expect(state.fail).not.toHaveBeenCalled();
  await runAdopt(argv);
  expect(pushSpec).toHaveBeenCalledTimes(1);
  expect(readIntentFile(path.join(dir,'intent.md'))?.context?.briefChoices).toEqual(state.choices);
 });
 it('refuses an older server before publishing a choice-less hosted proposal',async()=>{
  state.enabled=false;await expect(runAdopt(argv)).rejects.toThrow('cannot adopt');
  expect(pushSpec).not.toHaveBeenCalled();expect(fs.readFileSync(path.join(dir,'intent.md'),'utf8')).toContain(localClaim);
 });
 it('keeps local choices if completion fails to return the canonical records',async()=>{
  state.omitted=true;await expect(runAdopt(argv)).rejects.toThrow('omitted a choice');
  expect(fs.readFileSync(path.join(dir,'intent.md'),'utf8')).toContain(localClaim);
 });
});
