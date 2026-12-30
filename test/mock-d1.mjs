/**
 * 内存版 D1 mock：实现 worker.js 用到的固定 SQL 语义（LWW UPSERT、daily 查询、按 server_ts 增量查询）
 * 仅用于本地单元测试与 Playwright 端到端测试，不会打进部署包。
 */
export function createMockD1() {
  const rows = new Map(); // key: `${space}\u0000${kind}\u0000${key}`
  const norm = sql => String(sql).replace(/\s+/g, ' ').trim();

  function runOne(sqlRaw, args) {
    const sql = norm(sqlRaw);
    if (sql.startsWith('CREATE TABLE') || sql.startsWith('CREATE INDEX')) {
      return { success: true, meta: { changes: 0 } };
    }
    if (sql.startsWith('INSERT INTO sync_items')) {
      let [space, kind, key, ts, serverTs, data] = args;
      if (args.length === 4) { // meta/qclear 专用语句
        space = args[0]; kind = 'meta'; key = 'qclear';
        ts = args[1]; serverTs = args[2]; data = args[3];
      }
      const k = space + '\u0000' + kind + '\u0000' + key;
      const old = rows.get(k);
      if (!old || ts >= old.ts) {
        rows.set(k, { space, kind, key, ts, server_ts: serverTs, data });
        return { success: true, meta: { changes: 1 } };
      }
      return { success: true, meta: { changes: 0 } };
    }
    if (sql.startsWith(`SELECT data FROM sync_items WHERE space = ? AND kind = 'meta' AND key = 'daily'`)) {
      const r = rows.get(args[0] + '\u0000meta\u0000daily');
      return { data: r ? r.data : null };
    }
    if (sql.startsWith('SELECT kind, key, ts, data FROM sync_items WHERE space = ? AND server_ts > ?')) {
      const [space, since, limit] = args;
      const list = [...rows.values()]
        .filter(r => r.space === space && r.server_ts > since)
        .sort((a, b) => a.server_ts - b.server_ts)
        .slice(0, limit)
        .map(r => ({ kind: r.kind, key: r.key, ts: r.ts, data: r.data }));
      return { results: list, success: true };
    }
    throw new Error('MockD1 未实现的 SQL: ' + sql);
  }

  function makeStmt(sql, args = []) {
    return {
      sql, args,
      bind(...nextArgs) { return makeStmt(sql, nextArgs); },
      async run() { return runOne(sql, args); },
      async first() { const r = runOne(sql, args); return r && r.results ? r.results[0] || null : (r || null); },
      async all() { return runOne(sql, args); }
    };
  }

  return {
    rows, // 测试断言可直接查看
    prepare(sql) { return makeStmt(sql, []); },
    async batch(stmts) {
      return stmts.map(s => runOne(s.sql, s.args || []));
    }
  };
}
