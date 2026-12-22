import { expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import guard from '../extensions/cron-guard.js';

it('meters counters only, with no prompt, argument, response, or credential in the record', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meter-'));
  const folder = path.join(root,'runs','example');
  const target = path.join(folder,'.counter-abc123.jsonl');
  const prior = {...process.env};
  try {
    fs.mkdirSync(folder, {recursive:true});
    fs.writeFileSync(target,'',{mode:0o600});
    process.env.PI_CRON_DIR = root;
    process.env.STEWARD_METER = target;
    const hooks = new Map<string,(event:unknown)=>void>();
    guard({on:(name:string,fn:(event:unknown)=>void)=>hooks.set(name,fn)} as never);
    expect(hooks.has('tool_call')).toBe(true);
    hooks.get('agent_start')!({});
    hooks.get('message_end')!({message:{role:'user',content:'PRIVATE'}});
    hooks.get('message_end')!({message:{role:'assistant',credentialId:'PRIVATE',model:'demo',
      content:[{type:'toolCall',arguments:'PRIVATE'},{type:'text',text:'PRIVATE'}],
      usage:{input:10,output:4,cacheRead:60,cacheWrite:1,cost:{total:0.01}}}});
    hooks.get('agent_end')!({messages:['PRIVATE']});
    const text=fs.readFileSync(target,'utf8');
    expect(text).not.toContain('PRIVATE');
    const events=text.trim().split('\n').map(s=>JSON.parse(s));
    expect(events.map(e=>e.event)).toEqual(['start','message','end']);
    expect(events[1]).toMatchObject({model:'demo',input:10,output:4,cacheRead:60,cacheWrite:1,cost:0.01,tools:1});
    fs.renameSync(target, target+'.old');
    fs.symlinkSync(target+'.old',target);
    hooks.get('agent_end')!({});
    expect(fs.readFileSync(target,'utf8')).toBe(text);
  } finally {
    for (const name of ['PI_CRON_DIR','STEWARD_METER']) {
      if (prior[name]===undefined) delete process.env[name]; else process.env[name]=prior[name];
    }
    fs.rmSync(root,{recursive:true,force:true});
  }
});
