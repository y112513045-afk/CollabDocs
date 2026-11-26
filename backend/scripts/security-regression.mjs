#!/usr/bin/env node
// Comprehensive automated security & correctness regression suite (isolated port + isolated SQLite DB)
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { fileURLToPath } from 'url';
import ExcelJS from 'exceljs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(ROOT, '..');
const PORT = 3101;
const BASE = 'http://localhost:' + PORT;
const DB_FILE = path.join(ROOT, 'prisma', 'sec-test.db');
const PRISMA_CLI = path.join(ROOT, 'node_modules', 'prisma', 'build', 'index.js');
const STRONG_TEST_SECRET = 'test_only_strong_random_secret_9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d';

const baseEnv = {
  ...process.env,
  PORT: String(PORT),
  NODE_ENV: 'production',
  SEED_DEMO_DATA: 'true',
  ALLOW_SELF_REGISTER: 'false',
  JWT_SECRET: STRONG_TEST_SECRET,
  DATABASE_URL: 'file:./sec-test.db',
};

const results = [];
function check(name, cond, extra = '') {
  results.push({ name, ok: !!cond });
  console.log((cond ? 'PASS' : 'FAIL') + ' | ' + name + (extra ? ' | ' + extra : ''));
}

function cleanupDbFiles() {
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const f = DB_FILE + suffix;
    try { if (fs.existsSync(f)) fs.rmSync(f, { force: true }); } catch {}
  }
}

async function j(url, opts = {}) {
  const r = await fetch(url, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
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
    await new Promise(r => setTimeout(r, 300));
  }
  return false;
}

function startServer(envOverride = {}) {
  return spawn(process.execPath, ['dist/app.js'], {
    cwd: ROOT,
    env: { ...baseEnv, ...envOverride },
    stdio: 'ignore',
  });
}

async function stopServer(proc) {
  if (!proc) return;
  try { proc.kill(); } catch {}
  await new Promise(r => setTimeout(r, 500));
}

// Minimal Engine.IO v4 / Socket.IO v4 polling client (zero external dependencies)
class PollingSocket {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.sid = null;
    this.events = [];
    this.waiters = [];
    this.closed = false;
    this.pollAbort = null;
  }

  async connect() {
    const r = await fetch(`${this.baseUrl}/socket.io/?EIO=4&transport=polling`);
    const txt = await r.text();
    const meta = JSON.parse(txt.slice(1));
    this.sid = meta.sid;
    await this.sendRaw('40');
    this._startLoop();
    await this.waitForRawConnect();
  }

  async waitForRawConnect() {
    // Wait briefly for namespace ack ('40') on initial poll
    await new Promise(r => setTimeout(r, 150));
  }

  _startLoop() {
    (async () => {
      while (!this.closed) {
        this.pollAbort = new AbortController();
        try {
          const r = await fetch(`${this.baseUrl}/socket.io/?EIO=4&transport=polling&sid=${this.sid}`, {
            signal: this.pollAbort.signal,
          });
          if (!r.ok) break;
          const txt = await r.text();
          for (const pkt of txt.split('\x1e')) {
            if (!pkt) continue;
            if (pkt === '2') {
              await this.sendRaw('3').catch(() => {});
            } else if (pkt.startsWith('42')) {
              try {
                const [ev, data] = JSON.parse(pkt.slice(2));
                this._dispatch(ev, data);
              } catch {}
            } else if (pkt === '41' || pkt === '1') {
              this.closed = true;
            }
          }
        } catch {
          if (this.closed) break;
          await new Promise(r => setTimeout(r, 50));
        }
      }
    })();
  }

  _dispatch(ev, data) {
    const idx = this.waiters.findIndex(w => w.evName === ev && w.predicate(data));
    if (idx >= 0) {
      const w = this.waiters.splice(idx, 1)[0];
      clearTimeout(w.timer);
      w.resolve(data);
      return;
    }
    this.events.push({ ev, data });
  }

  async sendRaw(body) {
    await fetch(`${this.baseUrl}/socket.io/?EIO=4&transport=polling&sid=${this.sid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body,
    });
  }

  async emit(event, payload) {
    await this.sendRaw('42' + JSON.stringify([event, payload]));
  }

  waitForEvent(evName, predicate = () => true, timeoutMs = 1500) {
    const idx = this.events.findIndex(e => e.ev === evName && predicate(e.data));
    if (idx >= 0) return Promise.resolve(this.events.splice(idx, 1)[0].data);
    return new Promise(resolve => {
      const entry = { evName, predicate, resolve, timer: null };
      entry.timer = setTimeout(() => {
        const wi = this.waiters.indexOf(entry);
        if (wi >= 0) this.waiters.splice(wi, 1);
        resolve(null);
      }, timeoutMs);
      this.waiters.push(entry);
    });
  }

  async drain(ms = 200) {
    await new Promise(r => setTimeout(r, ms));
    this.events = [];
  }

  close() {
    this.closed = true;
    try { if (this.pollAbort) this.pollAbort.abort(); } catch {}
    if (this.sid) {
      this.sendRaw('41').catch(() => {});
    }
  }
}

let server = null;

try {
  // 0. Initialize clean database via Prisma schema (no pre-committed dev.db)
  cleanupDbFiles();
  const pushRes = spawnSync(process.execPath, [PRISMA_CLI, 'db', 'push', '--skip-generate', '--accept-data-loss'], {
    cwd: ROOT,
    env: baseEnv,
    encoding: 'utf8',
  });
  check('Prisma db push creates clean DB', pushRes.status === 0);
  if (pushRes.status !== 0) throw new Error(pushRes.stderr || pushRes.stdout);

  // 1. NV-07: Production JWT guard rejects public template secret
  const jwtGuardCheck = spawnSync(
    process.execPath,
    ['-e', "require('./dist/config/jwt.js')"],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        JWT_SECRET: 'please_change_to_a_random_64_char_secret_xxxxxxxxxxxxxxxx',
      },
      encoding: 'utf8',
    }
  );
  check('NV-07: Public template JWT_SECRET rejected in production', jwtGuardCheck.status !== 0);

  // Start server #1
  server = startServer();
  const healthy1 = await waitHealth();
  check('Server #1 healthy', healthy1);
  if (!healthy1) throw new Error('Server #1 failed to start');

  // Login built-in fictional accounts
  const adminLogin = await j(BASE + '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  check('Admin login succeeds', adminLogin.ok && adminLogin.d.user?.systemRole === 'superadmin');
  let adminH = { Authorization: 'Bearer ' + adminLogin.d.token };

  const editorLogin = await j(BASE + '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'editor', password: 'admin123' }),
  });
  const editorH = { Authorization: 'Bearer ' + editorLogin.d.token };
  const editorId = editorLogin.d.user.id;

  const viewerLogin = await j(BASE + '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'viewer', password: 'admin123' }),
  });
  const viewerH = { Authorization: 'Bearer ' + viewerLogin.d.token };
  const viewerId = viewerLogin.d.user.id;

  // 2. Omission 1: Unshared admin document doc-demo-002 must not appear in viewer GET /api/documents
  const viewerDocs = await j(BASE + '/api/documents', { headers: viewerH });
  const seesUnsharedDemo2 = (viewerDocs.d.documents || []).some(d => d.id === 'doc-demo-002');
  check('Omission 1: GET /api/documents hides unshared admin docs', !seesUnsharedDemo2);

  // 3. NV-01: Ordinary user creating a doc gets doc-local admin, NOT global superadmin role creation
  const docByEditor = await j(BASE + '/api/documents', {
    method: 'POST',
    headers: editorH,
    body: JSON.stringify({ title: 'editor-own-doc' }),
  });
  check('Editor creates own doc', docByEditor.ok);
  const roleByDocAdmin = await j(BASE + '/api/roles', {
    method: 'POST',
    headers: editorH,
    body: JSON.stringify({ name: 'rogue_role_1', permissions: {} }),
  });
  check('NV-01: Doc-local admin cannot create global roles (403)', roleByDocAdmin.status === 403);

  // 4. NV-02 & NV-03: Batch import assigns unique random password & displayName "超级管理员" does NOT elevate
  const csvBody = '厂别,姓名,工卡号\nS1,测试超级管理员,IMP001\nS2,测试普通员,IMP002\n';
  const form = new FormData();
  form.append('file', new Blob([csvBody], { type: 'text/csv' }), 'members.csv');
  const impRes = await fetch(BASE + '/api/users/import', {
    method: 'POST',
    headers: adminH,
    body: form,
  });
  const impJson = await impRes.json();
  const imp001Cred = (impJson.createdCredentials || []).find(c => c.employeeId === 'IMP001');
  const imp002Cred = (impJson.createdCredentials || []).find(c => c.employeeId === 'IMP002');
  check(
    'NV-02: Imported users get distinct random passwords',
    Boolean(imp001Cred && imp002Cred && imp001Cred.initialPassword !== imp002Cred.initialPassword && imp001Cred.initialPassword !== 'admin123')
  );
  const badDefaultLogin = await j(BASE + '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'IMP001', password: 'admin123' }),
  });
  check('NV-02: Imported user rejects admin123 (401)', badDefaultLogin.status === 401);

  const imp001Login = await j(BASE + '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'IMP001', password: imp001Cred.initialPassword }),
  });
  check('NV-02: Imported user logs in with initial password & mustChangePassword=true', imp001Login.ok && imp001Login.d.user.mustChangePassword === true);
  const imp001OldH = { Authorization: 'Bearer ' + imp001Login.d.token };

  const roleByDisplayName = await j(BASE + '/api/roles', {
    method: 'POST',
    headers: imp001OldH,
    body: JSON.stringify({ name: 'rogue_role_2', permissions: {} }),
  });
  check('NV-03: displayName containing 超级管理员 rejected for global role creation (403)', roleByDisplayName.status === 403);

  // 5. NV-04: Password change / admin reset revokes prior tokens
  const changePwRes = await j(BASE + '/api/auth/change-password', {
    method: 'POST',
    headers: imp001OldH,
    body: JSON.stringify({ currentPassword: imp001Cred.initialPassword, newPassword: 'NewStrongPass!23' }),
  });
  check('NV-02/NV-04: Self change-password issues fresh token & clears flag', changePwRes.ok && changePwRes.d.user.mustChangePassword === false);
  const imp001OldMe = await j(BASE + '/api/auth/me', { headers: imp001OldH });
  check('NV-04: Pre-change bearer rejected by /api/auth/me (401)', imp001OldMe.status === 401);

  const imp001NewH = { Authorization: 'Bearer ' + changePwRes.d.token };
  const imp001Id = changePwRes.d.user.id;
  const adminResetRes = await j(BASE + '/api/users/' + imp001Id, {
    method: 'PATCH',
    headers: adminH,
    body: JSON.stringify({ password: 'AdminResetPass!99' }),
  });
  check('Admin resets member password', adminResetRes.ok);
  const imp001AfterResetMe = await j(BASE + '/api/auth/me', { headers: imp001NewH });
  check('NV-04: Pre-admin-reset bearer rejected by /api/auth/me (401)', imp001AfterResetMe.status === 401);

  // 6. NV-05: Closed registration rejects stale / non-manager bearers
  const regDenied = await j(BASE + '/api/auth/register', {
    method: 'POST',
    headers: editorH,
    body: JSON.stringify({ username: 'rogue_reg', password: 'password123' }),
  });
  check('NV-05: Closed registration denies doc-admin non-manager token (403)', regDenied.status === 403);

  // 7. Create a factory test document for NV-06, NV-17..25, NV-30, Socket, Soft-delete
  const mkDoc = await j(BASE + '/api/documents', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ title: 'sec-factory-doc' }),
  });
  const docId = mkDoc.d.document.id;
  await j(BASE + '/api/documents/' + docId, {
    method: 'PUT',
    headers: adminH,
    body: JSON.stringify({
      data: {
        columns: [
          { name: '厂别', field: 'f', type: 'text', width: 80 },
          { name: '任务', field: 't', type: 'text', width: 200 },
          { name: '备注', field: 'n', type: 'text', width: 120 },
          { name: '推送周期', field: 'p', type: 'text', width: 80 },
        ],
        rows: [
          { f: 'S1', t: 'S1_INITIAL', n: 's1n', p: '1d' },
          { f: 'S2', t: 'S2_SECRET_ROW', n: 's2n', p: '1w' },
        ],
        logs: [],
        lockedCols: [],
      },
    }),
  });
  // Lock column index 2 (备注)
  await j(BASE + '/api/documents/' + docId + '/data', {
    method: 'PATCH',
    headers: adminH,
    body: JSON.stringify({ operation: { type: 'col-lock', payload: { colIndex: 2, locked: true } } }),
  });
  // Add S1 editor, S2 viewer, and S2 editor
  await j(BASE + '/api/documents/' + docId + '/members', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ userId: editorId, role: 'editor' }),
  });
  await j(BASE + '/api/documents/' + docId + '/members', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ userId: viewerId, role: 'viewer' }),
  });
  const imp002Login = await j(BASE + '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'IMP002', password: imp002Cred.initialPassword }),
  });
  const s2EditorH = { Authorization: 'Bearer ' + imp002Login.d.token };
  const s2EditorId = imp002Login.d.user.id;
  await j(BASE + '/api/documents/' + docId + '/members', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ userId: s2EditorId, role: 'editor' }),
  });

  // 8. NV-19: Empty-department user fails closed
  const emptyDeptReg = await j(BASE + '/api/auth/register', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ username: 'EMPTYDEPT', password: 'Password123', displayName: '无厂别员', employeeId: 'EMPTYDEPT', mustChangePassword: false }),
  });
  const emptyDeptId = emptyDeptReg.d.user.id;
  const emptyDeptH = { Authorization: 'Bearer ' + emptyDeptReg.d.token };
  await j(BASE + '/api/documents/' + docId + '/members', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ userId: emptyDeptId, role: 'editor' }),
  });
  const emptyGet = await j(BASE + '/api/documents/' + docId, { headers: emptyDeptH });
  const emptyPatch = await j(BASE + '/api/documents/' + docId + '/data', {
    method: 'PATCH',
    headers: emptyDeptH,
    body: JSON.stringify({ operation: { type: 'cell-update', payload: { row: 0, col: 1, newValue: 'X' } } }),
  });
  const emptyExport = await fetch(BASE + '/api/documents/' + docId + '/export?format=csv', { headers: emptyDeptH });
  check(
    'NV-19: Blank department fails closed (0 rows on GET, 403 on PATCH & export)',
    emptyGet.ok && emptyGet.d.data.rows.length === 0 && emptyPatch.status === 403 && emptyExport.status === 403
  );

  // 9. NV-20: Factory-scoped JSON history filtering (S2 edit must not leak to S1 editor)
  const s2Edit = await j(BASE + '/api/documents/' + docId + '/data', {
    method: 'PATCH',
    headers: s2EditorH,
    body: JSON.stringify({ operation: { type: 'cell-update', payload: { row: 1, col: 1, newValue: 'S2_SECRET_MARKER' } } }),
  });
  check('S2 editor edits S2 row', s2Edit.ok);
  const s1DocGet = await j(BASE + '/api/documents/' + docId, { headers: editorH });
  const s1LogsGet = await j(BASE + '/api/documents/' + docId + '/logs?limit=20', { headers: editorH });
  const leakedInDataLogs = JSON.stringify(s1DocGet.d.data?.logs || []).includes('S2_SECRET_MARKER');
  const leakedInApiLogs = JSON.stringify(s1LogsGet.d.logs || []).includes('S2_SECRET_MARKER');
  check('NV-20: S2 edit absent from S1 data.logs and /logs', !leakedInDataLogs && !leakedInApiLogs);

  // 10. NV-23: Noncanonical PATCH colIndex:"0" rejected
  const strColDel = await j(BASE + '/api/documents/' + docId + '/data', {
    method: 'PATCH',
    headers: editorH,
    body: JSON.stringify({ operation: { type: 'col-delete', payload: { colIndex: '0' } } }),
  });
  check('NV-23: String colIndex:"0" rejected (400)', strColDel.status === 400);

  // 11. NV-24 & NV-25: PUT authorization, metadata-only non-member denial, locked col & factory merge
  const nonMemberReg = await j(BASE + '/api/auth/register', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ username: 'OUTSIDER', password: 'Password123', displayName: '非成员', employeeId: 'OUTSIDER', department: 'S1', mustChangePassword: false }),
  });
  const outsiderH = { Authorization: 'Bearer ' + nonMemberReg.d.token };
  const putMetaOutsider = await j(BASE + '/api/documents/' + docId, {
    method: 'PUT',
    headers: outsiderH,
    body: JSON.stringify({ title: 'HACKED_TITLE' }),
  });
  check('NV-25: Non-member metadata PUT rejected (403) without leaking settings', putMetaOutsider.status === 403 && !putMetaOutsider.d.document);

  const putLockedCell = await j(BASE + '/api/documents/' + docId, {
    method: 'PUT',
    headers: editorH,
    body: JSON.stringify({
      data: {
        columns: s1DocGet.d.data.columns,
        rows: [{ f: 'S1', t: 'S1_UPDATED', n: 'TAMPERED_LOCKED', p: '1d' }],
      },
    }),
  });
  check('NV-24: PUT rejects locked column cell modification (403)', putLockedCell.status === 403);

  const putCrossFactory = await j(BASE + '/api/documents/' + docId, {
    method: 'PUT',
    headers: editorH,
    body: JSON.stringify({
      data: {
        columns: s1DocGet.d.data.columns,
        rows: [{ f: 'S2', t: 'S2_HIJACK', n: 's1n', p: '1d' }],
      },
    }),
  });
  check('NV-24: PUT rejects foreign-factory row submission (403)', putCrossFactory.status === 403);

  const putValidS1 = await j(BASE + '/api/documents/' + docId, {
    method: 'PUT',
    headers: editorH,
    body: JSON.stringify({
      data: {
        columns: s1DocGet.d.data.columns,
        rows: [{ f: 'S1', t: 'S1_SAVED_OK', n: 's1n', p: '1d' }],
        logs: [{ time: '2026-01-01T00:00:00.000Z', user: '<img onerror=alert(1)>', action: 'cell-update', details: { row: 1 } }],
      },
    }),
  });
  const adminCheckAfterPut = await j(BASE + '/api/documents/' + docId, { headers: adminH });
  const s2StillIntact = adminCheckAfterPut.d.data?.rows?.some(r => r.f === 'S2' && r.t === 'S2_SECRET_ROW' || r.t === 'S2_SECRET_MARKER');
  const forgedLogBlocked = !JSON.stringify(adminCheckAfterPut.d.data?.logs || []).includes('<img onerror=alert(1)>');
  check('NV-24/NV-15: Valid S1 PUT preserves S2 rows and ignores forged logs', putValidS1.ok && s2StillIntact && forgedLogBlocked);

  // 12. NV-17 & NV-18: CSV bare CR quoting & XLSX scalar enforcement
  await j(BASE + '/api/documents/' + docId + '/data', {
    method: 'PATCH',
    headers: editorH,
    body: JSON.stringify({ operation: { type: 'cell-update', payload: { row: 0, col: 1, newValue: 'safe\r=1+1' } } }),
  });
  const csvExpRes = await fetch(BASE + '/api/documents/' + docId + '/export?format=csv', { headers: editorH });
  const csvExpText = await csvExpRes.text();
  check('NV-17: CSV export quotes cell containing bare CR', csvExpText.includes('"safe\r=1+1"'));

  const objPatchRes = await j(BASE + '/api/documents/' + docId + '/data', {
    method: 'PATCH',
    headers: editorH,
    body: JSON.stringify({ operation: { type: 'cell-update', payload: { row: 0, col: 1, newValue: { formula: '1+1', result: 0 } } } }),
  });
  check('NV-18: PATCH rejects non-scalar object cell value (400)', objPatchRes.status === 400);

  const xlsxExpRes = await fetch(BASE + '/api/documents/' + docId + '/export?format=xlsx', { headers: editorH });
  const xlsxBuf = Buffer.from(await xlsxExpRes.arrayBuffer());
  const wbVerify = new ExcelJS.Workbook();
  await wbVerify.xlsx.load(xlsxBuf);
  let hasFormulaCell = false;
  wbVerify.eachSheet(ws => {
    ws.eachRow(r => {
      r.eachCell(c => { if (c.formula) hasFormulaCell = true; });
    });
  });
  check('NV-18: XLSX export writes no native formula cells', xlsxExpRes.ok && !hasFormulaCell);

  // 13. NV-22: Non-superadmin manager cannot downgrade or remove non-owner admin member
  const mgrReg = await j(BASE + '/api/auth/register', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ username: 'MGR01', password: 'Password123', displayName: '管理员M', employeeId: 'MGR01', department: 'S1', mustChangePassword: false }),
  });
  const mgrId = mgrReg.d.user.id;
  await j(BASE + '/api/users/' + mgrId, {
    method: 'PATCH',
    headers: adminH,
    body: JSON.stringify({ systemRole: 'manager' }),
  });
  const mgrLogin = await j(BASE + '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'MGR01', password: 'Password123' }),
  });
  const mgrH = { Authorization: 'Bearer ' + mgrLogin.d.token };
  await j(BASE + '/api/documents/' + docId + '/members', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ userId: mgrId, role: 'manager' }),
  });
  await j(BASE + '/api/documents/' + docId + '/members', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ userId: imp001Id, role: 'admin' }),
  });
  const mgrDowngrade = await j(BASE + '/api/documents/' + docId + '/members', {
    method: 'POST',
    headers: mgrH,
    body: JSON.stringify({ userId: imp001Id, role: 'viewer' }),
  });
  check('NV-22: Manager cannot downgrade non-owner document admin (403)', mgrDowngrade.status === 403);

  // 14. NV-06: Factory transfer takes effect immediately on existing bearer
  const editorTokenBeforeTransfer = editorH;
  await j(BASE + '/api/users/' + editorId, {
    method: 'PATCH',
    headers: adminH,
    body: JSON.stringify({ department: 'S2' }),
  });
  const editorDocAfterTransfer = await j(BASE + '/api/documents/' + docId, { headers: editorTokenBeforeTransfer });
  const rowsAfterTransfer = editorDocAfterTransfer.d.data?.rows || [];
  check(
    'NV-06: Factory transfer S1->S2 immediately filters existing token to S2 only',
    rowsAfterTransfer.length > 0 && rowsAfterTransfer.every(r => r.f === 'S2')
  );
  // Restore editor back to S1 for socket test
  await j(BASE + '/api/users/' + editorId, {
    method: 'PATCH',
    headers: adminH,
    body: JSON.stringify({ department: 'S1' }),
  });

  // 15. Socket.IO tests: NV-09, NV-10, NV-11, NV-12, NV-26, NV-27
  const sockOutsider = new PollingSocket(BASE);
  const sockS1Editor = new PollingSocket(BASE);
  const sockS2Viewer = new PollingSocket(BASE);
  const sockS2Editor = new PollingSocket(BASE);
  await Promise.all([sockOutsider.connect(), sockS1Editor.connect(), sockS2Viewer.connect(), sockS2Editor.connect()]);

  // Non-member join rejected
  await sockOutsider.emit('join:document', { documentId: docId, token: nonMemberReg.d.token, user: { name: 'outsider' } });
  const outsiderPresence = await sockOutsider.waitForEvent('presence:list', () => true, 700);
  check('NV-09: Non-member cannot join document Socket room', outsiderPresence === null);

  // Authorized peers join
  await sockS1Editor.emit('join:document', { documentId: docId, token: editorLogin.d.token });
  await sockS1Editor.waitForEvent('presence:list');
  await sockS2Viewer.emit('join:document', { documentId: docId, token: viewerLogin.d.token });
  await sockS2Viewer.waitForEvent('presence:list');
  await sockS2Editor.emit('join:document', { documentId: docId, token: imp002Login.d.token });
  await sockS2Editor.waitForEvent('presence:list');
  await sockS1Editor.drain(300);
  await sockS2Viewer.drain(300);

  // NV-12: Anonymous null cursor:move does not crash server
  await sockOutsider.emit('cursor:move', null);
  const healthAfterNull = await waitHealth(2000);
  check('NV-12: Null cursor:move does not crash server', healthAfterNull);

  // NV-09: Viewer cannot relay cellUpdate
  await sockS2Viewer.emit('document:update', {
    documentId: docId,
    update: { type: 'cellUpdate', row: 1, col: 1, field: 't', value: 'VIEWER_FORGED' },
  });
  const viewerRelayToS2 = await sockS2Editor.waitForEvent('document:update', d => d.update?.value === 'VIEWER_FORGED', 700);
  check('NV-09: Viewer cannot relay cellUpdate via Socket', viewerRelayToS2 === null);

  // NV-10: S2 editor cellUpdate reaches S2 viewer, NOT S1 editor
  await sockS2Editor.emit('document:update', {
    documentId: docId,
    update: { type: 'cellUpdate', row: 1, col: 1, field: 't', value: 'S2_SOCKET_ONLY' },
  });
  const s2ViewerGot = await sockS2Viewer.waitForEvent('document:update', d => d.update?.value === 'S2_SOCKET_ONLY', 1200);
  const s1EditorGot = await sockS1Editor.waitForEvent('document:update', d => d.update?.value === 'S2_SOCKET_ONLY', 700);
  check('NV-10: Socket broadcast reaches same-factory S2 peer and excludes S1 peer', Boolean(s2ViewerGot) && s1EditorGot === null);

  // NV-11: Membership removal evicts connected socket from receiving further updates
  await j(BASE + '/api/documents/' + docId + '/members/' + viewerId, { method: 'DELETE', headers: adminH });
  await sockS2Editor.emit('document:update', {
    documentId: docId,
    update: { type: 'cellUpdate', row: 1, col: 1, field: 't', value: 'AFTER_REVOKE' },
  });
  const revokedGot = await sockS2Viewer.waitForEvent('document:update', d => d.update?.value === 'AFTER_REVOKE', 700);
  check('NV-11: Revoked member socket receives no updates after removal', revokedGot === null);

  // NV-26: Switching documents without explicit leave cleans up old room on disconnect
  const docId2 = docByEditor.d.document.id;
  await sockS1Editor.emit('join:document', { documentId: docId2, token: editorLogin.d.token });
  await sockS1Editor.waitForEvent('presence:list');
  sockS1Editor.close();
  sockOutsider.close();
  sockS2Viewer.close();
  sockS2Editor.close();
  await new Promise(r => setTimeout(r, 300));

  // Verify fresh admin socket joining docId does not receive stale S1 editor presence
  const sockAdminCheck = new PollingSocket(BASE);
  await sockAdminCheck.connect();
  await sockAdminCheck.emit('join:document', { documentId: docId, token: adminLogin.d.token });
  const adminPresence = await sockAdminCheck.waitForEvent('presence:list');
  const staleEditorPresent = (adminPresence?.users || []).some(u => u.userId === editorId);
  check('NV-26: Multi-document switch + disconnect leaves no stale presence', !staleEditorPresent);
  sockAdminCheck.close();

  // 16. NV-30 & Soft-delete policy: /api/tasks/rows checks visibility, and deleted doc returns 404 everywhere
  const rowsNonMember = await j(BASE + '/api/tasks/rows?documentId=' + docId, { headers: outsiderH });
  check('NV-30: Non-member /api/tasks/rows denied (403)', rowsNonMember.status === 403);

  const delRes = await j(BASE + '/api/documents/' + docId, { method: 'DELETE', headers: adminH });
  check('Document soft-deleted', delRes.ok);
  const [gDel, pDel, patchDel, expDel, logDel, rowDel] = await Promise.all([
    j(BASE + '/api/documents/' + docId, { headers: editorH }),
    j(BASE + '/api/documents/' + docId, { method: 'PUT', headers: editorH, body: JSON.stringify({ title: 'X' }) }),
    j(BASE + '/api/documents/' + docId + '/data', { method: 'PATCH', headers: editorH, body: JSON.stringify({ operation: { type: 'cell-update', payload: { row: 0, col: 1, newValue: 'X' } } }) }),
    fetch(BASE + '/api/documents/' + docId + '/export?format=csv', { headers: editorH }),
    j(BASE + '/api/documents/' + docId + '/logs', { headers: editorH }),
    j(BASE + '/api/tasks/rows?documentId=' + docId, { headers: editorH }),
  ]);
  check(
    'Policy: Soft-deleted document returns 404 across GET/PUT/PATCH/export/logs/tasks-rows',
    [gDel.status, pDel.status, patchDel.status, expDel.status, logDel.status, rowDel.status].every(s => s === 404)
  );

  // 17. NV-08: Modify admin password + demo doc, restart server #2, verify state NOT overwritten
  await j(BASE + '/api/auth/change-password', {
    method: 'POST',
    headers: adminH,
    body: JSON.stringify({ currentPassword: 'admin123', newPassword: 'ChangedAdmin!2026' }),
  });
  await stopServer(server);
  server = startServer();
  const healthy2 = await waitHealth();
  check('Server #2 healthy after restart', healthy2);
  const oldAdminAfterRestart = await j(BASE + '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  const newAdminAfterRestart = await j(BASE + '/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: 'admin', password: 'ChangedAdmin!2026' }),
  });
  check(
    'NV-08: Restart preserves changed admin password (does not reset to admin123)',
    oldAdminAfterRestart.status === 401 && newAdminAfterRestart.ok
  );

  await stopServer(server);
  server = null;

  // 18. NV-28, Omission 2, Policy #3: Scheduler resilience & permission/soft-delete check via direct dist import
  const schedScript = `
    process.env.DATABASE_URL = 'file:./sec-test.db';
    const { getPrisma } = require('./dist/config/database.js');
    const { runSchedulerTick, pushRow } = require('./dist/services/taskScheduler.js');
    (async () => {
      const prisma = getPrisma();
      const emitted = [];
      const mockIo = { to: (room) => ({ emit: (ev, data) => emitted.push({ room, ev, data }) }) };
      // Create a poison doc with null row, and a valid doc with only editor (not viewer) as member
      const poison = await prisma.document.create({
        data: {
          title: 'poison-doc',
          ownerId: 'user-admin',
          docType: 'spreadsheet',
          status: 1,
          settings: JSON.stringify({
            columns: [{ name: '厂别', field: 'f' }, { name: '周期', field: 'p' }],
            rows: [null, { f: 'S1', p: '1d' }],
          }),
        },
      });
      const scoped = await prisma.document.create({
        data: {
          title: 'scoped-doc',
          ownerId: 'user-admin',
          docType: 'spreadsheet',
          status: 1,
          settings: JSON.stringify({
            columns: [{ name: '厂别', field: 'f' }, { name: '任务', field: 't' }, { name: '周期', field: 'p' }],
            rows: [{ f: 'S2', t: 'RestrictedS2Task', p: '1d' }],
          }),
        },
      });
      // Give viewer NO permission on scoped-doc; give user-editor permission only (department=S1)
      await prisma.permission.create({ data: { documentId: scoped.id, userId: 'user-editor', role: 'editor' } });
      await runSchedulerTick(mockIo);
      // Poison doc must not crash tick, and viewer (S2, non-member of scoped-doc) must not be notified
      const leakedToViewer = emitted.some(e => e.room === 'user:user-viewer' && e.data?.documentId === scoped.id);
      // Soft-delete scoped-doc and test pushRow returns false (cancels in-flight push)
      await prisma.document.update({ where: { id: scoped.id }, data: { status: 0 } });
      const deliveredAfterDelete = await pushRow(mockIo, JSON.parse(scoped.settings), scoped.id, scoped.title, 0);
      console.log(JSON.stringify({ ok: !leakedToViewer && deliveredAfterDelete === false, emittedCount: emitted.length }));
    })().catch(e => { console.error(e); process.exit(1); });
  `;
  const schedRes = spawnSync(process.execPath, ['-e', schedScript], {
    cwd: ROOT,
    env: baseEnv,
    encoding: 'utf8',
  });
  let schedParsed = { ok: false };
  try { schedParsed = JSON.parse(schedRes.stdout.trim().split('\n').pop()); } catch {}
  check('NV-28 & Omission 2 & Policy #3: Scheduler tolerates null rows, enforces doc access, cancels deleted in-flight push', schedRes.status === 0 && schedParsed.ok);

  // 19. NV-13..16: Frontend HTML static & formula-evaluator VM checks
  const html = fs.readFileSync(path.join(REPO_ROOT, 'demo', 'collab-docs-demo.html'), 'utf8');
  check(
    'NV-15/16/13/27: Frontend escapes logUser & onlineDots title and resets notifications/user room',
    html.includes('escHtml(logUser') &&
      html.includes('title="${escHtml(names)}"') &&
      html.includes('resetNotificationState()') &&
      html.includes('leaveUserRoom()')
  );

  // Extract formula functions from HTML and verify NV-14 memoization & budget
  const fnStart = html.indexOf('function colLetter(idx)');
  const fnEnd = html.indexOf('function formatFormulaResult(v)');
  const formulaCode = html.slice(fnStart, fnEnd);
  const sandbox = { console };
  vm.createContext(sandbox);
  vm.runInContext(formulaCode, sandbox);
  const chainCols = [{ field: 'c0', name: 'A' }];
  const chainRows = [{ c0: '1' }];
  for (let i = 1; i <= 30; i++) {
    chainRows.push({ c0: `=A${i}+A${i}` });
  }
  const t0 = Date.now();
  const dagVal = sandbox.evaluateFormula(chainRows[30].c0, chainRows, chainCols, 30, 0);
  const elapsed = Date.now() - t0;
  check('NV-14: Acyclic duplicate-ref chain evaluates with memoization in <50ms', dagVal === Math.pow(2, 30) && elapsed < 50);

  let concatExceeded = false;
  try {
    const bigRows = [{ c0: 'x'.repeat(3000) }, { c0: '=CONCAT(A1,A1,A1,A1)' }];
    sandbox.evaluateFormula(bigRows[1].c0, bigRows, chainCols, 1, 0);
  } catch {
    concatExceeded = true;
  }
  check('NV-14: Oversized CONCAT result trips output length budget', concatExceeded);
} catch (err) {
  console.error('Security regression fatal error:', err);
  results.push({ name: 'Fatal error free', ok: false });
} finally {
  await stopServer(server);
  cleanupDbFiles();
  // Clean up test runtime data files generated under backend/data during test
  for (const fname of ['task-notifications.json', 'push-track.json', 'users.json']) {
    try {
      const f = path.join(ROOT, 'data', fname);
      if (fs.existsSync(f)) fs.rmSync(f, { force: true });
    } catch {}
  }
}

const failed = results.filter(r => !r.ok);
console.log(`\n==== Security Regression: ${results.length - failed.length}/${results.length} PASS ====`);
process.exit(failed.length ? 1 : 0);
