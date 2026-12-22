import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import extension from '../src/index.js';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { Scheduler } from '../src/scheduler.js';
import { runJob } from '../src/runner.js';
import type { Job } from '../src/types.js';

let root: string;
let store: Store;
let db: DatabaseSync;
const job: Job = {id:'demo', enabled:true, schedule:'* * * * *', steps:[
  {name:'probe',condition:'echo {{UNDEFINED_VAR}}',run:{type:'exec', command:'true'}}
]};
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(),'interrupt-'));
  store = new Store(join(root,'db'));
  db = new DatabaseSync(join(root,'db'));
});
afterEach(() => {
  db.close();
  store.close();
  fs.rmSync(root, {recursive:true, force:true});
});

it('leaves concurrent manual and scheduled work alone; only a dead owner is interrupted', () => {
  const first = store.recordRun('x','w','manual','a');
  const second = store.recordRun('x','w','cron','b');
  store.progress(first,'queue:2',30000);
  store.detectExitedOwners();
  expect(store.history('x').map(x=>x.status)).toEqual(['running','running']);
  db.prepare('UPDATE run_progress SET pid=2147483647 WHERE run_id=?').run(first);
  store.detectExitedOwners();
  store.finishRun(second,'success');
  if (process.platform==='linux') {
    expect(store.history('x').map(x=>x.status)).toEqual(['success','orphaned']);
    expect(db.prepare('SELECT reason FROM run_progress WHERE run_id=?').get(first)?.reason).toBe('owner-exited');
    expect(()=>store.finishRun(first,'success')).toThrow();
  }
});

it('captures exceptions outside step handlers and records bounded evidence', async () => {
  await expect(runJob(job,{dataDir:root,store,piBin:'pi',trigger:'manual',defaults:{}})).rejects.toThrow();
  expect(store.history('demo')[0].status).toBe('orphaned');
  expect(db.prepare('SELECT phase,reason FROM run_progress').get()).toMatchObject({phase:'condition:1',reason:'runner-exception'});
});

it('does not replay a claimed slot after interrupted fire; a paused job cannot claim', async () => {
  let fired=0;
  const scheduler = () => new Scheduler({ownerId:'test',store,running:new Set(),loadJobs:async()=>[job],
    fire:async()=>{fired++;throw new Error('interrupted');}});
  const at = new Date();
  await expect(scheduler().tick(at)).rejects.toThrow('interrupted');
  await scheduler().tick(at);
  expect(fired).toBe(1);
  store.patch('demo',{enabled:false});
  expect(store.claimSlot('demo','another-minute')).toBe(false);
});

it.each([true, false])('retains manual tools with embedded scheduler = %s', async (embedded) => {
  vi.stubEnv('PI_CRON_DIR', root);
  const start = vi.spyOn(Scheduler.prototype, 'start').mockImplementation(() => {});
  const events = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  const tools: string[] = [];
  const api = {
    on: events.set.bind(events),
    registerTool: ({name}: {name: string}) => tools.push(name),
    registerCommand() {},
  };
  const ctx = {hasUI: false, sessionManager: {getEntries: () => []}};
  try {
    extension(api as never, embedded ? undefined : {embeddedScheduler: false});
    await events.get('session_start')!({}, ctx);
    expect(start).toHaveBeenCalledTimes(embedded ? 1 : 0);
    expect(tools).toEqual(expect.arrayContaining(['run_job', 'list_jobs', 'job_history']));
  } finally {
    await events.get('session_shutdown')?.({}, ctx);
    start.mockRestore();
    vi.unstubAllEnvs();
  }
});


it('rejects a concurrent mutation even through another store', () => {
  const peer = new Store(join(root, 'db'));
  try {
    const rid = store.recordRun('x','w','manual','a',true);
    expect(() => peer.recordRun('x','w','cron','b',true)).toThrow(/already running/);
    store.finishRun(rid, 'success');
    expect(peer.recordRun('x','w','cron','b',true)).toBeGreaterThan(rid);
  } finally { peer.close(); }
});

it.each([1, 2, 127])('only exit 1 is a no-op; got %i', async (code) => {
  const gate = {...job, steps: [{...job.steps[0], condition: `exit ${code}`}]};
  const r = await runJob(gate,{dataDir:root,store,piBin:'pi',trigger:'manual',defaults:{}});
  expect(r.success).toBe(code === 1);
  const [step] = JSON.parse(fs.readFileSync(join(r.runDir,'steps.json'),'utf8'));
  expect(Boolean(step.skipped)).toBe(code === 1);
});
