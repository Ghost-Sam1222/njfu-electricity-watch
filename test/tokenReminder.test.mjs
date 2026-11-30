import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const query = fileURLToPath(new URL('../src/query-electricity.mjs', import.meta.url));
const privateClaim = 'SYNTHETIC_PRIVATE_CLAIM';
const mock = `
import { appendFileSync } from 'node:fs';
globalThis.Date = class extends Date {
  constructor(...args) {
    super(...(args.length ? args : ['2027-01-31T01:00:00Z']));
  }
};
globalThis.fetch = async input => {
  const url = new URL(input);
  if (url.hostname === 'bark.invalid') {
    const [, , title, body] = url.pathname.split('/').map(decodeURIComponent);
    appendFileSync('pushes.ndjson', JSON.stringify({ title, body, icon: url.searchParams.get('icon') }) + '\\n');
    return new Response(process.env.BARK_REJECT === 'yes' ? '{"code":400}' : '{"code":200}');
  }
  if (process.env.CAS_STATUS === '401') return new Response('', { status: 401 });
  if (process.env.CAS_STATUS === 'business-401') return new Response('{"code":401}');
  return new Response('{"code":200,"map":{"showData":{"剩余电量":100}}}');
};
`;

function mockToken(expiresAt) {
  const payload = Buffer.from(JSON.stringify({ exp: Date.parse(expiresAt) / 1000, sub: privateClaim }));
  return `Bearer e30.${payload.toString('base64url')}.signature`;
}

async function fixture(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'token-reminder-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'targets.json'), JSON.stringify({
    targets: [{ id: 'lighting', name: '照明插座', feeitemid: 489, autoResolve: false }]
  }));
  await writeFile(path.join(dir, 'pushes.ndjson'), '');
  return {
    run(token, { status = '200', barkReject = false } = {}) {
      const run = spawnSync(process.execPath, [
        '--import', `data:text/javascript,${encodeURIComponent(mock)}`, query, '--config', 'targets.json'
      ], {
        cwd: dir, encoding: 'utf8', timeout: 5000,
        env: {
          PATH: process.env.PATH,
          SYNJONES_AUTH: token,
          BARK_URL: 'https://bark.invalid/fake-key/',
          BARK_ICON_URL: 'https://example.invalid/icon.png',
          BARK_REJECT: barkReject ? 'yes' : 'no',
          CAS_STATUS: status
        }
      });
      assert.ifError(run.error);
      assert.equal(run.status, status === '200' ? 0 : 1, run.stderr);
      assert.ok(!run.stdout.includes(privateClaim) && !run.stderr.includes(privateClaim));
    },
    async pushes() {
      const content = await readFile(path.join(dir, 'pushes.ndjson'), 'utf8');
      assert.ok(!content.includes(privateClaim));
      return content.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    async state() {
      const content = await readFile(path.join(dir, 'docs/data/notification-state.json'), 'utf8');
      assert.ok(!content.includes(privateClaim));
      return JSON.parse(content);
    }
  };
}

test('JWT expiry alerts once in the seven-day window and resets after a longer renewal', async t => {
  const { run, pushes, state } = await fixture(t);
  const outside = mockToken('2027-02-07T01:00:01Z');
  const inside = mockToken('2027-02-07T01:00:00Z');
  run('not-a-jwt');
  run(outside);
  assert.deepEqual(await pushes(), []);
  run(inside);
  run(inside);
  const [notice, ...extra] = await pushes();
  assert.deepEqual(extra, []);
  assert.match(notice.title, /令牌即将到期/);
  assert.match(notice.body, /2027年2月7日 09:00（北京时间）/);
  assert.equal(notice.icon, 'https://example.invalid/icon.png');
  assert.equal((await state()).tokenExpiryReminderSent, true);
  run(outside);
  assert.equal((await state()).tokenExpiryReminderSent, undefined);
  run(inside);
  assert.equal((await pushes()).length, 2);
});

test('401 sends one renewal reminder per incident and collection still fails', async t => {
  const { run, pushes, state } = await fixture(t);
  const token = mockToken('2027-01-30T00:00:00Z');
  run(token, { status: '401' });
  run(token, { status: 'business-401' });
  const [notice, ...extra] = await pushes();
  assert.deepEqual(extra, []);
  assert.match(notice.title, /请更新令牌/);
  assert.match(notice.body, /401/);
  assert.equal((await state()).tokenUnauthorizedReminderSent, true);
  run(token);
  assert.equal((await state()).tokenUnauthorizedReminderSent, undefined);
  run(token, { status: 'business-401' });
  assert.equal((await pushes()).length, 2);
});

test('an unsuccessful Bark response leaves the expiry reminder eligible for retry', async t => {
  const { run, pushes, state } = await fixture(t);
  const token = mockToken('2027-02-02T00:00:00Z');
  run(token, { barkReject: true });
  assert.equal((await state()).tokenExpiryReminderSent, undefined);
  run(token);
  assert.equal((await state()).tokenExpiryReminderSent, true);
  assert.equal((await pushes()).length, 2);
});
