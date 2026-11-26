#!/usr/bin/env node
// 冒烟测试：独立端口 + 独立数据库启动服务，验证核心链路后退出
// 用法：npm run smoke（需先 npm run build）
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = 3100;
const BASE = 'http://localhost:' + PORT;
const DB_FILE = path.join(ROOT, 'prisma', 'smoke.db');
const PRISMA_CLI = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');
const env = { ...process.env, PORT: String(PORT), NODE_ENV: 'development', DATABASE_URL: 'file:./smoke.db' };

function cleanupDbFiles() {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const f = DB_FILE + suffix;
    try { if (fs.existsSync(f)) fs.rmSync(f, { force: true }); } catch {}
  }
}

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));
}
async function j(url, opts = {}) {
  const r = await fetch(url, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const d = await r.json().catch(() => ({}));
  return { ok: r.ok, status: r.status, d };
}
async function waitHealth(timeoutMs = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(BASE + '/health');
      if (r.ok) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 400));
  }
  return false;
}

let server = null;
try {
  // 1. Initialize isolated SQLite database directly from schema.prisma
  cleanupDbFiles();
  const pushRes = spawnSync(process.execPath, [PRISMA_CLI, 'db', 'push', '--skip-generate', '--accept-data-loss'], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
  });
  if (pushRes.status !== 0) {
    throw new Error('prisma db push failed: ' + (pushRes.stderr || pushRes.stdout || pushRes.status));
  }

  // 2. 启动服务
  server = spawn(process.execPath, ['dist/app.js'], { cwd: ROOT, env, stdio: 'ignore' });
  const healthy = await waitHealth();
  check('服务启动并健康检查通过', healthy);
  if (!healthy) throw new Error('服务未启动');

  // 3. 登录
  const login = await j(BASE + '/api/auth/login', { method: 'POST', body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  check('默认管理员登录', login.ok && login.d.user && login.d.user.role === 'admin');
  const H = { Authorization: 'Bearer ' + login.d.token };

  // 4. 创建厂别表
  const mk = await j(BASE + '/api/documents', { method: 'POST', headers: H, body: JSON.stringify({ title: 'smoke-doc', docType: 'spreadsheet' }) });
  const docId = mk.d.document && mk.d.document.id;
  check('创建文档', !!docId);
  await j(BASE + '/api/documents/' + docId, { method: 'PUT', headers: H, body: JSON.stringify({ data: {
    columns: [
      { name: '厂别', field: 'f', type: 'text', width: 80 },
      { name: '任务', field: 't', type: 'text', width: 200 },
      { name: '推送周期', field: 'p', type: 'text', width: 80 },
    ],
    rows: [{ f: 'S1', t: 'A', p: '1d' }, { f: 'W2', t: 'B', p: '1w' }],
    logs: [], lockedCols: [],
  } }) });

  // 5. 厂别行级隔离
  const uname = 'smoke_' + Date.now().toString(36);
  const reg = await j(BASE + '/api/auth/register', { method: 'POST', body: JSON.stringify({ username: uname, password: 'admin123', displayName: '冒烟测试', employeeId: uname, department: 'S1' }) });
  check('注册厂别用户', reg.ok);
  const uid = reg.d.user && reg.d.user.id;
  await j(BASE + '/api/documents/' + docId + '/members', { method: 'POST', headers: H, body: JSON.stringify({ username: uname, role: 'editor' }) });
  const uLogin = await j(BASE + '/api/auth/login', { method: 'POST', body: JSON.stringify({ username: uname, password: 'admin123' }) });
  const UH = { Authorization: 'Bearer ' + uLogin.d.token };
  const uDoc = (await j(BASE + '/api/documents/' + docId, { headers: UH })).d;
  check('读取按厂别过滤', uDoc.data.rows.length === 1 && uDoc.data.rows[0].f === 'S1' && Array.isArray(uDoc.data.rowReal));
  const editOwn = await j(BASE + '/api/documents/' + docId + '/data', { method: 'PATCH', headers: UH, body: JSON.stringify({ operation: { type: 'cell-update', payload: { row: 0, col: 1, newValue: 'A1', expectedValue: 'A' } } }) });
  check('编辑本厂别行成功', editOwn.ok);
  const editOther = await j(BASE + '/api/documents/' + docId + '/data', { method: 'PATCH', headers: UH, body: JSON.stringify({ operation: { type: 'cell-update', payload: { row: 1, col: 1, newValue: 'X' } } }) });
  check('越权编辑他厂别行被拒(403)', editOther.status === 403);
  const conflict = await j(BASE + '/api/documents/' + docId + '/data', { method: 'PATCH', headers: UH, body: JSON.stringify({ operation: { type: 'cell-update', payload: { row: 0, col: 1, newValue: 'A2', expectedValue: '过期旧值' } } }) });
  check('冲突检测返回 409', conflict.status === 409);

  // 6. 导出与通知
  const exp = await fetch(BASE + '/api/documents/' + docId + '/export?format=xlsx', { headers: H });
  check('导出 XLSX', exp.ok && (exp.headers.get('content-type') || '').includes('spreadsheet'));
  const notif = await j(BASE + '/api/tasks/notifications', { headers: H });
  check('通知接口可用', notif.ok && Array.isArray(notif.d.notifications));

  // 7. 清理
  await j(BASE + '/api/documents/' + docId, { method: 'DELETE', headers: H });
  if (uid) await j(BASE + '/api/users/' + uid, { method: 'DELETE', headers: H });
} catch (e) {
  console.error('冒烟测试异常:', e.message);
  results.push({ name: '执行未抛异常', ok: false });
} finally {
  try { if (server) server.kill(); } catch {}
  await new Promise(r => setTimeout(r, 500));
  cleanupDbFiles();
}

const failed = results.filter(r => !r.ok);
console.log('\n==== 冒烟测试: ' + (results.length - failed.length) + '/' + results.length + ' 通过 ====');
process.exit(failed.length ? 1 : 0);
