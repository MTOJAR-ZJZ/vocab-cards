#!/usr/bin/env node
/**
 * D1 数据库自动准备脚本（在 npm run build 时运行，先于 npx wrangler deploy）：
 *  - 在 Cloudflare Workers Builds 环境里（内置 Cloudflare 认证环境变量），自动查找/创建 vocab-cards-db，
 *    并把真实 database_id 写回 wrangler.jsonc，供紧随其后的 npx wrangler deploy 使用。
 *  - 本地开发未登录 wrangler 时：自动跳过、保留原占位符，不阻塞 HTML 构建。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DB_NAME = 'vocab-cards-db';
const WRANGLER_CFG = path.join(ROOT, 'wrangler.jsonc');
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/ig;
const ZERO_ID = '00000000-0000-0000-0000-000000000000';
const isCloudflareCI = !!process.env.CLOUDFLARE_ACCOUNT_ID;

function findWranglerRunner() {
  const local = path.join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  if (fs.existsSync(local)) return { cmd: process.execPath, prefix: [local], shell: false };
  return { cmd: 'npx', prefix: ['wrangler'], shell: process.platform === 'win32' };
}
const runner = findWranglerRunner();

function runWrangler(args) {
  return execFileSync(runner.cmd, [...runner.prefix, ...args], {
    cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: runner.shell, timeout: 90000
  });
}

function extractUuid(text) {
  const matches = (String(text || '').match(UUID_RE) || []).filter(u => u.toLowerCase() !== ZERO_ID);
  return matches[0] || '';
}

function tryInfo() {
  try {
    const out = runWrangler(['d1', 'info', DB_NAME, '--json']);
    return extractUuid(out);
  } catch (_) { return ''; }
}

function tryCreate() {
  try {
    const out = runWrangler(['d1', 'create', DB_NAME]);
    return extractUuid(out);
  } catch (err) {
    const out = String(err.stdout || '') + '\n' + String(err.stderr || err.message || '');
    const id = extractUuid(out);
    return id || '';
  }
}

let dbId = '';
// 1) 优先 list 按名称匹配
try {
  const listOut = runWrangler(['d1', 'list', '--json']);
  const s = listOut.indexOf('['), e = listOut.lastIndexOf(']');
  const list = (s >= 0 && e > s) ? JSON.parse(listOut.slice(s, e + 1)) : [];
  const hit = Array.isArray(list) ? list.find(d => d && d.name === DB_NAME) : null;
  if (hit) dbId = hit.uuid || hit.id || '';
} catch (err) {
  if (!isCloudflareCI) {
    console.warn('[prepare-db] 本地未登录 wrangler（可忽略），跳过 D1 ID 自动配置：' + String(err.stderr || err.message || '').slice(0, 160).replace(/\s+/g, ' '));
    process.exit(0);
  }
  console.warn('[prepare-db] d1 list 未成功，尝试 d1 info / create 兜底…');
}

// 2) list 没拿到则尝试 info / create
if (!dbId) dbId = tryInfo();
if (!dbId) dbId = tryCreate();
if (!dbId) dbId = tryInfo(); // create 若因重名失败，再 info 一次拿真实 ID

if (!dbId) {
  console.error('[prepare-db] 未能获取或创建 D1 数据库 ' + DB_NAME + '。请检查 Cloudflare 构建令牌是否具备 D1 权限。');
  process.exit(isCloudflareCI ? 1 : 0);
}

let cfg = fs.readFileSync(WRANGLER_CFG, 'utf8');
cfg = cfg.replace(/("database_id"\s*:\s*")[^"]*(")/, '$1' + dbId + '$2');
fs.writeFileSync(WRANGLER_CFG, cfg, 'utf8');
console.log(`[prepare-db] D1 database_id 已写入 wrangler.jsonc：${dbId}`);
