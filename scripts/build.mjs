#!/usr/bin/env node
/**
 * 纯 Node 构建脚本（无需 Python，Cloudflare Workers Builds 自动构建时直接运行）：
 *   读取 src/seed/*.json -> 注入 src/template.html 的占位符
 *   输出 public/index.html（线上部署用）和根目录 index.html（本地双击离线使用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEED_DIR = path.join(ROOT, 'src', 'seed');
const TEMPLATE = path.join(ROOT, 'src', 'template.html');
const PENDING_DOMAINS = new Set(['低频词汇']); // 低频整体进待补充池（batch = 2）

const files = fs.readdirSync(SEED_DIR).filter(f => f.endsWith('.json')).sort();
const domains = [];
for (const f of files) {
  const data = JSON.parse(fs.readFileSync(path.join(SEED_DIR, f), 'utf8'));
  const batch = PENDING_DOMAINS.has(data.name) ? 2 : 1;
  const subs = data.subs.map(sub => ({
    name: sub.name,
    cards: sub.cards.map(pair => ({
      term: String(pair[0]).trim(),
      note: String(pair[1]).trim(),
      batch
    }))
  }));
  domains.push({ name: data.name, subs });
}

let html = fs.readFileSync(TEMPLATE, 'utf8');
const placeholder = '/*__SEED_JSON__*/[]';
if (!html.includes(placeholder)) {
  throw new Error('template.html 中找不到种子占位符 /*__SEED_JSON__*/[]');
}
html = html.replace(placeholder, JSON.stringify(domains));

if (!html.includes('</html>') || !html.includes('</script>')) {
  throw new Error('构建产物不完整（缺少 </html> 或 </script>）');
}

const pubDir = path.join(ROOT, 'public');
fs.mkdirSync(pubDir, { recursive: true });
fs.writeFileSync(path.join(pubDir, 'index.html'), html, 'utf8');
fs.writeFileSync(path.join(ROOT, 'index.html'), html, 'utf8');

const mainCount = domains.reduce((n, d) => n + d.subs.reduce((m, s) => m + s.cards.filter(c => c.batch === 1).length, 0), 0);
const totalCount = domains.reduce((n, d) => n + d.subs.reduce((m, s) => m + s.cards.length, 0), 0);
console.log('build ok -> public/index.html & index.html');
console.log(`domains=${domains.length} cards=${totalCount} main=${mainCount} pending=${totalCount - mainCount} size=${(Buffer.byteLength(html) / 1024).toFixed(1)}KB`);
