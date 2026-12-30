#!/usr/bin/env node
/**
 * 本地预览服务器（无需 Cloudflare 账号、无需 wrangler）：
 *   直接运行生产版 worker.js 的路由逻辑 + 内存版 D1 存储，托管 public/index.html 与 /api/sync。
 * 用法：node test/dev-server.mjs [--port 8792]
 * 注意：内存存储仅供本机预览/测试，进程退出后云端状态清空（浏览器本地 localStorage 不受影响）。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from '../worker.js';
import { createMockD1 } from './mock-d1.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
const portIdx = process.argv.indexOf('--port');
const PORT = portIdx >= 0 ? Number(process.argv[portIdx + 1]) : 8792;

const env = {
  DB: createMockD1(),
  ASSETS: {
    async fetch(request) {
      const u = new URL(request.url);
      let rel = decodeURIComponent(u.pathname);
      if (rel === '/' || !path.extname(rel)) rel = '/index.html';
      const fp = path.join(PUB, path.normalize(rel));
      if (!fp.startsWith(PUB) || !fs.existsSync(fp)) return new Response('Not found', { status: 404 });
      return new Response(fs.readFileSync(fp), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
    }
  }
};

const server = http.createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v);
      else if (Array.isArray(v)) headers.set(k, v.join(','));
    }
    const wreq = new Request(`http://127.0.0.1:${PORT}${req.url}`, { method: req.method, headers, body });
    const wres = await worker.fetch(wreq, env);
    res.writeHead(wres.status, Object.fromEntries(wres.headers.entries()));
    res.end(Buffer.from(await wres.arrayBuffer()));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e.message || e) }));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`六级词汇本地预览已启动: http://127.0.0.1:${PORT}/`);
});
