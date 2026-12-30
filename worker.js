/* ============================================================================
 * 六级词汇 · Cloudflare Worker（D1 增量云同步 + 静态网页托管）
 *
 * 特点：
 *   1) 开箱即用：首次请求自动建 D1 表，无需手动跑迁移命令，无需配置 TOKEN 环境变量。
 *      每个学习空间用随机「空间码」(X-Space) 隔离，空间码本身即访问凭证（22 位随机字符串，不可枚举）。
 *      （如自行在 Cloudflare 设置了环境变量/Secret TOKEN，则会额外要求请求头 X-Token 匹配。）
 *   2) 强一致 & 防覆盖：D1 (SQLite) 强一致存储；写入用原子 UPSERT + WHERE excluded.ts >= ts，
 *      保证「同一词条只有时间戳较新的记录能胜出」，旧请求/迟到请求永远不会覆盖新进度。
 *   3) 增量同步：客户端只上行变化的单词/已解决/疑问/删除标记，下行按 server_ts 游标只拉变化部分，
 *      日常一次同步通常只有几百字节到几 KB，不再是每次 0.5MB 全量。
 *   4) 多用户分发：不同空间码的数据完全隔离；分享纯网址时每位访客自动拥有独立空间。
 * ========================================================================== */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-Space, X-Token'
};

const MAX_BODY = 5 * 1024 * 1024; // 5MB 上限（正常增量只有几 KB）
const SPACE_RE = /^[A-Za-z0-9_-]{12,64}$/;

let schemaPromise = null;
function ensureSchema(db) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS sync_items (
          space TEXT NOT NULL,
          kind TEXT NOT NULL,
          key TEXT NOT NULL,
          ts INTEGER NOT NULL,
          server_ts INTEGER NOT NULL,
          data TEXT,
          PRIMARY KEY (space, kind, key)
        ) WITHOUT ROWID`),
        db.prepare(`CREATE INDEX IF NOT EXISTS idx_sync_space_ts ON sync_items(space, server_ts)`)
      ]);
    })().catch(err => { schemaPromise = null; throw err; });
  }
  return schemaPromise;
}

function jsonRes(code, obj) {
  return new Response(JSON.stringify(obj), {
    status: code,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, CORS)
  });
}

function cleanStr(v, max) {
  return typeof v === 'string' ? v.slice(0, max || 4000) : '';
}

/* 生成单条「新者胜」原子 UPSERT（D1 / SQLite 原生支持） */
function upsertStmt(db, space, kind, key, ts, serverTs, dataObj) {
  return db.prepare(`INSERT INTO sync_items (space, kind, key, ts, server_ts, data)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(space, kind, key) DO UPDATE SET
      ts = excluded.ts, server_ts = excluded.server_ts, data = excluded.data
    WHERE excluded.ts >= sync_items.ts`)
    .bind(space, kind, key, ts, serverTs, dataObj == null ? null : JSON.stringify(dataObj));
}

async function handleSync(request, url, env) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (request.method !== 'POST') return jsonRes(405, { error: 'method not allowed' });

  if (env.TOKEN) {
    const tok = request.headers.get('X-Token') || url.searchParams.get('token') || '';
    if (tok !== env.TOKEN) return jsonRes(401, { error: 'token 不正确' });
  }
  if (!env.DB) return jsonRes(500, { error: '未绑定 D1 数据库（binding 应为 DB）' });

  const space = request.headers.get('X-Space') || url.searchParams.get('space') || '';
  if (!SPACE_RE.test(space)) return jsonRes(400, { error: '无效的空间码（需 12~64 位字母数字）' });

  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > MAX_BODY) return jsonRes(413, { error: '请求体过大' });

  let body;
  try { body = await request.json(); } catch (_) { return jsonRes(400, { error: 'JSON 解析失败' }); }
  if (!body || typeof body !== 'object') return jsonRes(400, { error: '无效的请求 JSON' });

  try {
    await ensureSchema(env.DB);
    const now = Date.now();
    const stmts = [];

    // 1) 主库卡片（含自定义卡与刷新补入的卡）
    if (Array.isArray(body.cards)) {
      body.cards.slice(0, 3000).forEach(item => {
        if (!item || typeof item !== 'object') return;
        const c = item.card && typeof item.card === 'object' ? item.card : item;
        const d = cleanStr(item.d || item.domainName || c.domainName, 80);
        const s = cleanStr(item.s || item.subName || c.subName, 80);
        const t = cleanStr(c.term, 200);
        if (!t) return;
        const ts = Math.max(0, Number(c.updatedAt) || 0);
        // 只保留卡片本体字段，避免把冗余字段写库
        const cardData = {
          id: cleanStr(c.id, 80), term: t, note: cleanStr(c.note, 12000),
          level: Number(c.level == null ? 3 : c.level), updatedAt: ts,
          due: Number(c.due) || 0, interval: Number(c.interval) || 0,
          ease: Number(c.ease) || 2.5, reps: Number(c.reps) || 0,
          lapses: Number(c.lapses) || 0, lastReview: Number(c.lastReview) || 0
        };
        if (c.isNew) cardData.isNew = true;
        stmts.push(upsertStmt(env.DB, space, 'card', d + '||' + s + '||' + t, ts, now, cardData));
      });
    }

    // 2) 已解决库（m.deleted 表示墓碑：移回主库或移除）
    if (Array.isArray(body.mastered)) {
      body.mastered.slice(0, 3000).forEach(item => {
        if (!item || typeof item !== 'object') return;
        const m = item.m && typeof item.m === 'object' ? item.m : item;
        const d = cleanStr(item.d || m.domainName, 80);
        const s = cleanStr(item.s || m.subName, 80);
        const t = cleanStr(m.term || item.key, 200);
        if (!t) return;
        const ts = Math.max(0, Number(item.ts || m.masteredAt) || now);
        if (item.deleted || m.deleted) {
          stmts.push(upsertStmt(env.DB, space, 'mastered', d + '||' + s + '||' + t, ts, now, null));
        } else {
          const mData = {
            id: cleanStr(m.id, 80), term: t, note: cleanStr(m.note, 12000),
            domainName: d, subName: s, masteredAt: Number(m.masteredAt) || ts
          };
          stmts.push(upsertStmt(env.DB, space, 'mastered', d + '||' + s + '||' + t, mData.masteredAt, now, mData));
        }
      });
    }

    // 3) 疑问记录（含删除墓碑）
    if (Array.isArray(body.questions)) {
      body.questions.slice(0, 2000).forEach(item => {
        if (!item || typeof item !== 'object') return;
        const q = item.q && typeof item.q === 'object' ? item.q : item;
        const id = cleanStr(q.id || item.id, 80);
        if (!id) return;
        if (item.deleted || q.deleted) {
          const ts = Number(item.ts) || now;
          stmts.push(upsertStmt(env.DB, space, 'question', id, ts, now, null));
        } else {
          const ts = Number(q.updatedAt || q.createdAt) || now;
          stmts.push(upsertStmt(env.DB, space, 'question', id, ts, now, q));
        }
      });
    }

    // 4) 自定义待补充词（种子自带的 665 个待补充词无需同步，各端本地天然就有）
    if (Array.isArray(body.customPending)) {
      body.customPending.slice(0, 1000).forEach(item => {
        if (!item || !item.p) return;
        const p = item.p;
        const d = cleanStr(p.domainName, 80), s = cleanStr(p.subName, 80), t = cleanStr(p.term, 200);
        if (!t) return;
        const ts = Number(item.ts) || now;
        stmts.push(upsertStmt(env.DB, space, 'pending', d + '||' + s + '||' + t, ts, now, item.deleted ? null : p));
      });
    }

    // 5) 疑问清空时间戳（LWW：只保留最大的 qClearedAt）
    if (body.qClearedAt) {
      const qc = Number(body.qClearedAt) || 0;
      if (qc > 0) {
        stmts.push(env.DB.prepare(`INSERT INTO sync_items (space, kind, key, ts, server_ts, data)
          VALUES (?, 'meta', 'qclear', ?, ?, ?)
          ON CONFLICT(space, kind, key) DO UPDATE SET ts = excluded.ts, server_ts = excluded.server_ts, data = excluded.data
          WHERE excluded.ts >= sync_items.ts`)
          .bind(space, qc, now, JSON.stringify({ qClearedAt: qc })));
      }
    }

    // 6) 每日配额（服务端合并：日期取新、同日计数取大）
    if (body.daily && typeof body.daily === 'object') {
      const ld = body.daily;
      const row = await env.DB.prepare(`SELECT data FROM sync_items WHERE space = ? AND kind = 'meta' AND key = 'daily'`).bind(space).first();
      const sd = row && row.data ? JSON.parse(row.data) : {};
      let daily = sd;
      if ((ld.date || '') > (sd.date || '')) daily = ld;
      else if ((ld.date || '') === (sd.date || '')) {
        daily = {
          date: sd.date || '',
          newCount: Math.max(ld.newCount || 0, sd.newCount || 0),
          reviewCount: Math.max(ld.reviewCount || 0, sd.reviewCount || 0)
        };
      }
      stmts.push(upsertStmt(env.DB, space, 'meta', 'daily', now, now, daily));
    }

    // 分批执行（每批 200 条，避免 SQLite 单批语句数限制）
    for (let i = 0; i < stmts.length; i += 200) {
      await env.DB.batch(stmts.slice(i, i + 200));
    }

    // 7) 拉取自 since 以来的服务端变更（客户端会传重叠窗口，幂等合并不会出错）
    const since = Math.max(0, Number(body.since) || 0);
    const page = Math.min(Math.max(Number(body.limit) || 3000, 1), 5000);
    const rs = await env.DB.prepare(
      `SELECT kind, key, ts, data FROM sync_items WHERE space = ? AND server_ts > ? ORDER BY server_ts ASC LIMIT ?`
    ).bind(space, since, page).all();

    const changes = (rs.results || []).map(r => ({
      kind: r.kind,
      key: r.key,
      ts: r.ts,
      data: r.data == null ? null : JSON.parse(r.data)
    }));

    return jsonRes(200, {
      ok: true,
      serverTime: now,
      hasMore: changes.length >= page,
      changes
    });
  } catch (e) {
    return jsonRes(500, { error: String((e && e.message) || e) });
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/sync') return handleSync(request, url, env);
    if (url.pathname === '/api/health') return jsonRes(200, { ok: true, backend: 'd1' });
    if (url.pathname.startsWith('/api/')) return jsonRes(404, { error: 'not found' });
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Static assets binding (ASSETS) is missing.', { status: 404 });
  }
};
