import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {readFile,mkdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {resolve,join,sep} from 'node:path';
import {createHash} from 'node:crypto';
import * as yaml from 'js-yaml';
import {performRollout} from '../scripts/rollout-gate.mjs';
import {runRemotePhase} from '../deploy/remote-phase.mjs';
const exec=promisify(execFile);
test('auto-deploy: server identity, archive, command and recovery contracts',async()=>{
  const result=await exec(process.platform==='win32'?'python':'python3',['tests/autodeploy_contract_test.py'],{timeout:20000,windowsHide:true});
  assert.match(result.stderr,/Ran 24 tests/);assert.match(result.stderr,/OK/);
});
test('auto-deploy: public catalog and handshake production checks', async () => {
  const result = await exec(process.platform === 'win32' ? 'python' : 'python3', ['-O', 'tests/autodeploy_smoke_test.py'], { timeout: 20000, windowsHide: true });
  assert.match(result.stderr, /Ran 7 tests/);
  assert.match(result.stderr, /OK/);
});
test('auto-deploy: only confirmed candidate failures carry approved smoke codes through rollback', async () => {
  const { stdout } = await exec(process.platform === 'win32' ? 'python' : 'python3',
    ['-B', '-c', "import sys,json;sys.path.insert(0,'deploy/autodeploy');import providers;print(json.dumps(sorted(providers.SMOKE_CODES)))"],
    { windowsHide: true, timeout: 10000 });
  const codes = JSON.parse(stdout);
  assert.ok(codes.includes('SMOKE_PUBLIC_CATALOG_MISMATCH'));
  const completed = async (name, events, failure) => runRemotePhase(name, async () => {
    const event = { phase: name, finished_at: '2026-12-21T00:00:00Z', status: failure ? 'failed' : 'pass' };
    if (failure) throw { code: 1, stdout: JSON.stringify({ ...event, detail: 'private', ...failure }) };
    return { stdout: JSON.stringify(event) };
  }, event => events.push(event));
  for (const code of [...codes, 'SMOKE_PRIVATE_VALUE', ['SMOKE_PARTIAL_CATALOG']]) {
    const events = [];
    const run = name => () => completed(name, events);
    const result = await performRollout({ fence: run('fence'), drain: run('drain'), activate: run('activate'),
      verifyCandidate: () => completed('verify-candidate', events, { error_code: code }),
      rollback: run('rollback'), verifyPrevious: run('verify-previous'), resume: run('resume') });
    assert.equal(result.status, 'previous_restored_verified');
    assert.equal(result.public_resumed, true);
    assert.deepEqual(events.map(e => e.phase), ['fence', 'drain', 'activate', 'verify-candidate', 'rollback', 'verify-previous', 'resume']);
    assert.deepEqual(events[3], { phase: 'verify-candidate', status: 'failed', ...(codes.includes(code) ? { error_code: code } : {}) });
  }
  const events = [];
  await assert.rejects(completed('verify-candidate', events, { error_code: codes[0], operation_state_unknown: true }),
    { operation_state_unknown: true });
  assert.deepEqual(events, []);
  await assert.rejects(completed('activate', events, { error_code: codes[0] }));
  assert.deepEqual(events, [{ phase: 'activate', status: 'failed' }]);
});
test('auto-deploy: actual worker timeout event reaches the rollout uncertainty boundary',async()=>{
  const code=`import pathlib,sys,tempfile,subprocess
sys.path.insert(0,str(pathlib.Path.cwd()/'deploy/autodeploy'))
import worker as w
with tempfile.TemporaryDirectory() as temp:
 d=object.__new__(w.Deployment);d.job='7-2-8-1';d.directory=pathlib.Path(temp);d.record=d.directory/'record.json';d.data={'events':[]}
 def activate():
  if sys.argv[1]=='timeout':raise subprocess.TimeoutExpired(['systemctl','restart'],100)
  if sys.argv[1]=='signal':raise subprocess.CalledProcessError(-9,['systemctl','restart'])
  if sys.argv[1]=='term':raise subprocess.CalledProcessError(-15,['systemctl','restart'])
  if sys.argv[1]=='sudo-signal':raise subprocess.CalledProcessError(137,['sudo','systemctl','restart'])
  if sys.argv[1]=='sudo-term':raise subprocess.CalledProcessError(143,['sudo','systemctl','restart'])
  raise w.Rejected('COMPLETED_FAILURE')
 d.phase_activate=activate
 event=d.phase('activate')
 sys.exit(1 if event['status']=='failed' else 0)`;
  for(const mode of ['timeout','signal','term','sudo-signal','sudo-term','completed']){
    const calls=[];let fenced=false;
    const outcome=await performRollout({fence:async()=>{fenced=true;},drain:async()=>{},
      activate:()=>runRemotePhase('activate',()=>exec(process.platform==='win32'?'python':'python3',['-c',code,mode],{windowsHide:true})),
      verifyCandidate:async()=>assert.fail('failed activation cannot verify'),rollback:async()=>calls.push('rollback'),
      verifyPrevious:async()=>calls.push('verify-previous'),resume:async()=>{calls.push('resume');fenced=false;}});
    if(mode!=='completed'){assert.equal(outcome.status,'operation_state_unknown');assert.deepEqual(calls,[]);assert.equal(fenced,true);}
    else{assert.equal(outcome.status,'previous_restored_verified');assert.deepEqual(calls,['rollback','verify-previous','resume']);assert.equal(fenced,false);}
  }
});
test('auto-deploy: export binds passed package bytes to a clean, exact main source',async()=>{
  const parent=resolve('.runtime/export-contract');await mkdir(parent,{recursive:true});
  const root=await mkdtemp(join(parent,'case-')),script=resolve('scripts/export-deploy-package.mjs');
  assert.ok(root.startsWith(parent+sep));
  try{
    for(const path of ['.runtime','upstreams','supabase','deploy/autodeploy'])await mkdir(join(root,path),{recursive:true});
    await writeFile(join(root,'.gitignore'),'.runtime/\n');
    await writeFile(join(root,'package.json'),JSON.stringify({dependencies:{'korean-law-mcp':'4.14.2'}}));
    await writeFile(join(root,'upstreams/korean-taxlaw-mcp.json'),'{}');
    await writeFile(join(root,'supabase/schema.sql'),'select 1;');
    await writeFile(join(root,'deploy/autodeploy/controller.py'),'# trusted\n');
    const git=async args=>(await exec('git',args,{cwd:root,windowsHide:true})).stdout.trim();
    await git(['init','-q']);await git(['add','.']);
    await git(['-c','user.name=Contract','-c','user.email=contract@example.invalid','commit','-qm','fixture']);
    const head=await git(['rev-parse','HEAD']),artifact=join(root,'.runtime/tested.tgz');
    await writeFile(artifact,'tested bytes');
    const record={status:'pass',head,artifact,sha256:createHash('sha256').update('tested bytes').digest('hex')};
    const evidence=()=>writeFile(join(root,'.runtime/package-smoke-latest.json'),JSON.stringify(record));
    await evidence();
    const env={...process.env,GITHUB_REPOSITORY:'hyunae52/legal_harness',GITHUB_EVENT_NAME:'push',GITHUB_REF:'refs/heads/main',GITHUB_SHA:head,GITHUB_RUN_ID:'7',GITHUB_RUN_ATTEMPT:'2'};
    const exportPackage=overrides=>exec(process.execPath,[script],{cwd:root,env:{...env,...overrides},windowsHide:true});
    await exportPackage();
    const manifest=JSON.parse(await readFile(join(root,'.runtime/deploy-artifact/manifest.json'),'utf8'));
    assert.equal(manifest.head,head);assert.equal(manifest.package_sha256,record.sha256);
    assert.equal(await readFile(join(root,'.runtime/deploy-artifact/package.tgz'),'utf8'),'tested bytes');
    await assert.rejects(exportPackage({GITHUB_EVENT_NAME:'pull_request'}));
    await assert.rejects(exportPackage({GITHUB_SHA:'a'.repeat(40)}));
    record.head='b'.repeat(40);await evidence();await assert.rejects(exportPackage());
    record.head=head;await evidence();await writeFile(artifact,'replaced bytes');await assert.rejects(exportPackage());
    await writeFile(artifact,'tested bytes');await writeFile(join(root,'supabase/schema.sql'),'select 2;');
    await assert.rejects(exportPackage());
  }finally{assert.ok(root.startsWith(parent+sep));await rm(root,{recursive:true,force:true});}
});
test('auto-deploy: PR jobs have no deployment environment and activation cannot be cancelled by a newer push',async()=>{
  const review=yaml.load(await readFile('.github/workflows/review.yml','utf8'));
  const deploy=yaml.load(await readFile('.github/workflows/deploy.yml','utf8'));
  assert.equal(review.permissions.contents,'read');assert.equal(review.jobs.review.environment,undefined);
  for(const step of review.jobs.review.steps.filter(s=>s.name?.includes('deployment package')))assert.match(step.if,/github.event_name == 'push'.*refs\/heads\/main/);
  assert.equal(deploy.concurrency['cancel-in-progress'],false);
  assert.equal(deploy.jobs.deploy.environment,'production');
  assert.match(deploy.jobs.deploy.if,/workflow_run.event == 'push'/);
  assert.match(deploy.jobs.deploy.if,/head_repository.full_name == github.repository/);
  assert.equal(deploy.jobs.deploy.steps.find(s=>s.uses?.startsWith('actions/checkout@')).with.ref,'${{ steps.source.outputs.head }}');
  assert.equal(deploy.on.pull_request,undefined);assert.equal(deploy.on.pull_request_target,undefined);
});
