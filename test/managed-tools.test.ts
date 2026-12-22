import { afterEach, beforeEach, expect, it } from 'vitest';
import extension from '../src/index.js';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let root: string;
let previous: string | undefined;
const yaml = `jobs:
  - id: known
    schedule: "0 1 * * *"
    cwd: /tmp
    enabled: true
    steps:
      - name: main
        run: { type: exec, command: "true" }
  - id: waiting
    schedule: "0 2 * * *"
    cwd: /tmp
    enabled: true
    steps:
      - name: main
        run: { type: exec, command: "true" }
`;
function tools() {
  const found: Record<string, any> = {};
  const api = new Proxy({}, { get: (_t, key) => key === 'registerTool' ? (t: any) => { found[t.name] = t; } : () => undefined });
  (extension as any)(api, { embeddedScheduler: false });
  return found;
}
const jobsFile = () => join(root, 'config/jobs.yaml');
const call = (tool: any, params: object) => tool.execute('id', params, undefined, undefined, { cwd: root, hasUI: false });

beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'managed-'));
  previous = process.env.PI_CRON_DIR;
  process.env.PI_CRON_DIR = root;
  fs.mkdirSync(join(root, 'config'), { recursive: true });
  fs.writeFileSync(jobsFile(), yaml);
});
afterEach(() => {
  if (previous === undefined) delete process.env.PI_CRON_DIR; else process.env.PI_CRON_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});
function manage() {
  const db = new DatabaseSync(join(root, 'state/state.db'));
  db.exec("CREATE TABLE steward_control(mode TEXT); INSERT INTO steward_control VALUES('live'); CREATE TABLE steward_roster(job TEXT); INSERT INTO steward_roster VALUES('known')");
  db.close();
}

it('offers no edits that Steward would ignore, and leaves jobs.yaml untouched', async () => {
  tools(); // creates the database
  manage();
  const t = tools();
  expect(t).not.toHaveProperty('schedule_job');
  expect(t).not.toHaveProperty('remove_job');
  await expect(call(t.update_job, { id: 'known', schedule: '5 5 * * *' })).rejects.toThrow(/Steward/);
  expect(fs.readFileSync(jobsFile(), 'utf8')).toBe(yaml);
  await call(t.update_job, { id: 'known', enabled: false });
  expect(fs.readFileSync(jobsFile(), 'utf8')).toContain('enabled: false');
  const listed = (await call(t.list_jobs, {})).content[0].text;
  expect(listed).toMatch(/waiting — not released/);
  expect(listed).not.toMatch(/known — not released/);
});

it('keeps scheduling available on a host without Steward', async () => {
  const t = tools();
  await call(t.schedule_job, { name: 'new', schedule: '0 3 * * *', command: 'true' });
  expect(fs.readFileSync(jobsFile(), 'utf8')).toContain('0 3 * * *');
  await call(t.remove_job, { id: 'known' });
  expect(fs.readFileSync(jobsFile(), 'utf8')).not.toContain('id: known');
});
