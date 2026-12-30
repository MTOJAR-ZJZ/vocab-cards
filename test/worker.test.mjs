import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';
import { createMockD1 } from './mock-d1.mjs';

function makeReq(path, { method = 'GET', space = '', body = null, token = '' } = {}) {
  const headers = {};
  if (space) headers['X-Space'] = space;
  if (token) headers['X-Token'] = token;
  if (body != null) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  return new Request('https://vocab.test' + path, { method, headers, body });
}

const SPACE_A = 'SpaceA1234567890abcd';
const SPACE_B = 'SpaceB1234567890abcd';

function baseCard(term, updatedAt, level = 3) {
  return { term, note: '释义\nEN ' + term + '\n中文', level, updatedAt, due: 0, interval: 0, ease: 2.5, reps: 0, lapses: 0, lastReview: 0 };
}

test('空间码格式校验与隔离', async () => {
  const env = { DB: createMockD1() };
  const bad = await worker.fetch(makeReq('/api/sync', { method: 'POST', space: 'short', body: {} }), env);
  assert.equal(bad.status, 400);

  await worker.fetch(makeReq('/api/sync', {
    method: 'POST', space: SPACE_A, body: { cards: [{ d: '高频词汇', s: 'A', card: baseCard('alpha', 1000, 2) }] }
  }), env);

  const rb = await (await worker.fetch(makeReq('/api/sync', { method: 'POST', space: SPACE_B, body: { since: 0 } }), env)).json();
  assert.equal(rb.changes.length, 0, '空间 B 不应看到空间 A 的数据');

  const ra = await (await worker.fetch(makeReq('/api/sync', { method: 'POST', space: SPACE_A, body: { since: 0 } }), env)).json();
  assert.equal(ra.changes.length, 1);
  assert.equal(ra.changes[0].data.term, 'alpha');
});

test('LWW 原子防覆盖：旧时间戳迟到不会覆盖新进度', async () => {
  const env = { DB: createMockD1() };
  await worker.fetch(makeReq('/api/sync', {
    method: 'POST', space: SPACE_A, body: { cards: [{ d: '高频词汇', s: 'A', card: baseCard('beta', 5000, 1) }] }
  }), env);
  // 迟到的旧评级（level=4, ts=2000 < 5000）
  await worker.fetch(makeReq('/api/sync', {
    method: 'POST', space: SPACE_A, body: { cards: [{ d: '高频词汇', s: 'A', card: baseCard('beta', 2000, 4) }] }
  }), env);
  const r = await (await worker.fetch(makeReq('/api/sync', { method: 'POST', space: SPACE_A, body: { since: 0 } }), env)).json();
  const item = r.changes.find(x => x.kind === 'card');
  assert.equal(item.data.level, 1, '新记录 level=1 不能被旧时间戳 level=4 覆盖');
});

test('增量游标 since 只拉取窗口内变更，且删除墓碑生效', async () => {
  const env = { DB: createMockD1() };
  await worker.fetch(makeReq('/api/sync', {
    method: 'POST', space: SPACE_A, body: {
      mastered: [{ d: '高频词汇', s: 'A', m: { id: 'm1', term: 'gamma', note: '', masteredAt: 10000 } }],
      questions: [{ q: { id: 'q1', text: '什么是 gamma', createdAt: 10000 } }]
    }
  }), env);
  // 刚同步完的增量（since 使用重叠窗口会包含本次刚写的）
  const r1 = await (await worker.fetch(makeReq('/api/sync', { method: 'POST', space: SPACE_A, body: { since: 0 } }), env)).json();
  assert.equal(r1.changes.length, 2);
  // 紧接之后的增量（since 取服务端返回的 serverTime）不再包含已拉取的旧数据
  await new Promise(r => setTimeout(r, 5));
  const r2 = await (await worker.fetch(makeReq('/api/sync', { method: 'POST', space: SPACE_A, body: { since: r1.serverTime } }), env)).json();
  assert.equal(r2.changes.length, 0);

  // 疑问删除墓碑
  await worker.fetch(makeReq('/api/sync', {
    method: 'POST', space: SPACE_A, body: { questions: [{ id: 'q1', deleted: true, ts: Date.now() + 1000 }] }
  }), env);
  const r3 = await (await worker.fetch(makeReq('/api/sync', { method: 'POST', space: SPACE_A, body: { since: 0 } }), env)).json();
  const q = r3.changes.find(x => x.kind === 'question');
  assert.equal(q.data, null, '删除墓碑 data 应为 null');
});

test('daily 同日取最大计数、日期新者胜；可选 TOKEN 校验；静态资源回退', async () => {
  const env = { DB: createMockD1(), TOKEN: 'secret-token', ASSETS: { fetch: async () => new Response('HTML_OK') } };
  const noTok = await worker.fetch(makeReq('/api/sync', { method: 'POST', space: SPACE_A, body: {} }), env);
  assert.equal(noTok.status, 401);

  const p = { method: 'POST', space: SPACE_A, token: 'secret-token' };
  await worker.fetch(makeReq('/api/sync', { ...p, body: { daily: { date: '2026-12-31', newCount: 8, reviewCount: 3 } } }), env);
  await worker.fetch(makeReq('/api/sync', { ...p, body: { daily: { date: '2026-12-31', newCount: 5, reviewCount: 10 } } }), env);
  const r = await (await worker.fetch(makeReq('/api/sync', { ...p, body: { since: 0 } }), env)).json();
  const daily = r.changes.find(x => x.key === 'daily').data;
  assert.deepEqual(daily, { date: '2026-12-31', newCount: 8, reviewCount: 10 });

  const page = await worker.fetch(new Request('https://vocab.test/'), env);
  assert.equal(await page.text(), 'HTML_OK');
  const health = await (await worker.fetch(new Request('https://vocab.test/api/health'), env)).json();
  assert.equal(health.ok, true);
});

test('疑问清空水位 qClearedAt 写入、返回与 LWW 不后退', async () => {
  const env = { DB: createMockD1() };
  const r1Res = await worker.fetch(makeReq('/api/sync', {
    method: 'POST', space: SPACE_A, body: { qClearedAt: 50000, since: 0 }
  }), env);
  assert.equal(r1Res.status, 200);
  const r1 = await r1Res.json();
  const qc1 = r1.changes.find(x => x.kind === 'meta' && x.key === 'qclear');
  assert.ok(qc1 && qc1.data.qClearedAt === 50000);

  // 更旧的水位不能覆盖更新的水位
  await worker.fetch(makeReq('/api/sync', {
    method: 'POST', space: SPACE_A, body: { qClearedAt: 20000, since: 0 }
  }), env);
  const r2 = await (await worker.fetch(makeReq('/api/sync', { method: 'POST', space: SPACE_A, body: { since: 0 } }), env)).json();
  const qc2 = r2.changes.find(x => x.kind === 'meta' && x.key === 'qclear');
  assert.equal(qc2.data.qClearedAt, 50000);
});

test('URL 查询参数 ?space= 支持 sendBeacon 无自定义头场景', async () => {
  const env = { DB: createMockD1() };
  const res = await worker.fetch(makeReq('/api/sync?space=' + SPACE_A, {
    method: 'POST', body: { cards: [{ d: '中频词汇', s: 'B', card: baseCard('delta', 999, 2) }] }
  }), env);
  assert.equal(res.status, 200);
  assert.equal(env.DB.rows.size, 1);
});
