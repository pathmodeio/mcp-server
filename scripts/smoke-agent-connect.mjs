/** Packed MCP binary against a local HTTP fixture: late approval, lost redemption response, failed upload, exact-session retry. */
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const binary = process.env.PATHMODE_MCP_BIN || path.join(root,'packages/mcp-server/dist/index.js');
const temporary = fs.mkdtempSync(path.join(os.tmpdir(),'pathmode-agent-smoke-'));
const repo = path.join(temporary,'repo'), home = path.join(temporary,'home');
fs.mkdirSync(repo); fs.mkdirSync(home);
const id = '11111111-1111-4111-8111-111111111111';
const workspaceId = '22222222-2222-4222-8222-222222222222';
const productId = '33333333-3333-4333-8333-333333333333';
const sessionId = '44444444-4444-4444-8444-444444444444';
let apiKey = `pm_live_${'a'.repeat(64)}`;
let failSessionRead = false;
const deviceSecret = `pm_pair_${'x'.repeat(43)}`;
let starts=0, keys=0, creates=0, completions=0, approved=false, failUpload=true, revoked=false, denied=false, origin;
const requests=[];
const server = http.createServer(async(req,res)=>{
    let raw=''; for await (const chunk of req) raw+=chunk;
    const body=raw ? JSON.parse(raw) : {};
    requests.push({url:req.url,body});
    const send=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json'});res.end(JSON.stringify(value));};
    try {
        if (req.url.endsWith('/connect/start')) {
            starts++; assert.deepEqual(Object.keys(body).sort(),['client','clientVersion']);
            return send(200,{deviceSecret,userCode:'BCDF-GHJK',expiresAt:new Date(Date.now()+900_000).toISOString(),interval:5});
        }
        if (req.url.endsWith('/connect/token')) {
            assert.equal(body.deviceSecret,deviceSecret);
            if(failSessionRead) return send(503,{error:'Could not check connection'});
            if(denied) return send(403,{code:'ACCESS_DENIED'});
            if(!approved) return send(202,{code:'AUTHORIZATION_PENDING'});
            if(!keys) {
                assert.match(body.redemptionKey, /^pm_live_[a-f0-9]{64}$/);
                apiKey=body.redemptionKey; keys++;
                // The transaction committed, but the response never reached the CLI.
                res.destroy(); return;
            }
            assert.equal(body.redemptionKey,apiKey);
            return send(200,{apiKey:null,reusedCredential:true,clientGeneratedCredential:true,apiUrl:origin,sessionId,workspaceId,productId,
                ...(completions ? {adoptedIntentId:id} : {}),workspaceName:'Workspace',productName:'Product'});
        }
        assert.equal(req.headers.authorization,`Bearer ${apiKey}`);
        if(req.url==='/api/v1/intents/'+id && req.method==='GET')
            return send(revoked ? 401 : 200, revoked ? {error:'Invalid API key'} : {id,specAuthority:'repo'});
        if(req.url==='/api/v1/intents' && req.method==='POST') {
            if(failUpload) return send(503,{error:'temporary upload failure'});
            creates++; assert.equal(body.id,id); assert.equal(body.productId,productId);
            return send(200,{id,specVersion:'v1',origin:'agent',authorization:'pending'});
        }
        if(req.url.endsWith('/complete')) {
            assert.equal(body.sessionId,sessionId); assert.equal(body.intentId,id); completions++;
            return send(200,{ok:true});
        }
        if(req.url===`/api/v1/intents/${id}/original-request`) return send(200,{sourceDocumentId:'s',evidenceId:'e',title:body.title,characterCount:body.text.length,created:true});
        if(req.url.startsWith('/api/v1/connection/')) return send(200,{ok:true});
        return send(404,{error:`Unexpected request ${req.method} ${req.url}`});
    } catch(error) { send(500,{error:error.message}); }
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
origin=`http://127.0.0.1:${server.address().port}`;
async function run() {
    const child=spawn(process.execPath,[binary,'adopt',`--api-url=${origin}`,'--wait=0'],{
        cwd:repo, env:{PATH:process.env.PATH,HOME:home,USERPROFILE:home},stdio:['ignore','pipe','pipe'],
    });
    let output='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>output+=data);
    const code=await new Promise((resolve,reject)=>{child.on('error',reject);child.on('exit',resolve);});
    assert.ok(!output.includes(apiKey) && !output.includes(deviceSecret),'secrets must not be printed');
    return {code,output};
}
try {
    let result=await run();assert.notEqual(result.code,0);assert.equal(requests.length,0,'missing intent must not phone home');
    fs.writeFileSync(path.join(repo,'intent.md'),`---\nid: "${id}"\n---\n\n# Recover payment failures\n\n## Objective\nCustomers can retry failed payments so checkout abandonment falls.\n\n## Outcomes\n- Customers see a retry action after a payment timeout.\n`);
    result=await run();assert.notEqual(result.code,0);assert.match(result.output,/AUTHORIZATION_PENDING/);assert.equal(starts,1);assert.equal(keys,0);assert.equal(creates,0);
    approved=true;
    result=await run();assert.notEqual(result.code,0);assert.equal(keys,1);assert.equal(creates,0);
    const receipt=path.join(home,'.pathmode','pending',fs.readdirSync(path.join(home,'.pathmode','pending')).find(f=>f.endsWith('.json')));
    assert.equal(fs.statSync(receipt).mode & 0o777,0o600);
    const waiting=JSON.parse(fs.readFileSync(receipt));
    assert.equal(waiting.redemptionKey,apiKey); assert.equal(waiting.exchange,undefined);
    fs.writeFileSync(receipt,JSON.stringify({...waiting,expiresAt:'2000-01-01'}));
    result=await run();assert.notEqual(result.code,0);assert.match(result.output,/temporary upload failure/);assert.equal(keys,1);
    assert.equal(JSON.parse(fs.readFileSync(receipt)).exchange.sessionId,sessionId);
    failSessionRead=true;
    result=await run();assert.notEqual(result.code,0);assert.match(result.output,/Could not check connection/);
    assert.equal(JSON.parse(fs.readFileSync(receipt)).exchange.apiKey,apiKey);
    failSessionRead=false;
    failUpload=false;
    result=await run();assert.equal(result.code,0,result.output);assert.equal(starts,1);assert.equal(keys,1);assert.equal(creates,1);assert.equal(completions,1);
    assert.equal(fs.existsSync(receipt),false,'completion removes the pending secret and key copy');
    // The key was stored a moment ago; the session that ran adopt goes on without a restart.
    const attach=result.output.match(/run "([^"]* call attach_original_request [^"]*)"/)?.[1]; assert.ok(attach,result.output);
    const attached=await new Promise(resolve=>{
        const child=spawn(attach.replace('<JSON file>','-'),{cwd:repo,env:{PATH:process.env.PATH,HOME:home,USERPROFILE:home},shell:true,stdio:['pipe','pipe','pipe']});
        let output='';child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>output+=data);
        child.on('close',code=>resolve({code,output}));child.stdin.end(JSON.stringify({title:'ENG-1',text:'Let people retry a failed payment.'}));
    });
    assert.equal(attached.code,0,attached.output);
    assert.equal(requests.find(r=>r.url.endsWith('/original-request')).body.text,'Let people retry a failed payment.');
    assert.match(attached.output,/watch-review --file=intent\.md --keyless --build/);
    assert.ok(!attached.output.includes(apiKey),'secrets must not be printed');
    const completedFile=fs.readFileSync(path.join(repo,'intent.md'),'utf8');
    result=await run();assert.equal(result.code,0,result.output);assert.equal(creates,1,'completed retries cannot upload again');
    assert.match(result.output,/Already connected/);
    fs.writeFileSync(path.join(repo,'intent.md'),completedFile.replace(id,'55555555-5555-4555-8555-555555555555').replace(/^specVersion:.*\n/m,''));
    approved=false; result=await run(); assert.match(result.output,/AUTHORIZATION_PENDING/);assert.equal(starts,2);
    denied=true;result=await run();assert.match(result.output,/ACCESS_DENIED/);assert.equal(fs.existsSync(receipt),false);
    denied=false; revoked=true; fs.writeFileSync(path.join(repo,'intent.md'),completedFile);
    result=await run();assert.match(result.output,/AUTHORIZATION_PENDING/);assert.equal(starts,3,'revoked key can start fresh approval');
    assert.ok(!fs.readFileSync(path.join(repo,'.mcp.json'),'utf8').includes(apiKey));
    assert.ok(!fs.readFileSync(path.join(repo,'.pathmode/config.json'),'utf8').includes(apiKey));
    console.log('PASS: packed agent adoption precondition, late approval, secret permissions, lost-response recovery, transient session failures, failed-upload recovery, one key, one intent, no repeated upload, original request attached without a restart.');
} finally { await new Promise(resolve=>server.close(resolve));fs.rmSync(temporary,{recursive:true,force:true}); }
