import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import ExcelJS from 'exceljs';
import iconv from 'iconv-lite';
import { getPrisma } from '../config/database';
import { authMiddleware, AuthenticatedUser } from './auth.routes';
import { isSuperAdmin, isManagerLevel } from './role.routes';
import { isValidFactory, FACTORIES } from '../config/factories';
import { exportUsersToJson } from '../services/userJson';
import { uploadRateLimit } from '../middleware/rateLimit';

const router = Router();

const MAX_USER_IMPORT_ROWS = 5000;
const MAX_USER_IMPORT_COLS = 20;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
});

// List active users (superadmin/manager only)
router.get('/', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    if (!(await isManagerLevel(user.id))) return res.status(403).json({ error: '仅超级管理员/管理员可查看用户列表' });

    const prisma = getPrisma();
    const users = await prisma.user.findMany({
      where: { status: 1 },
      select: {
        id: true, username: true, displayName: true, email: true,
        employeeId: true, department: true, systemRole: true, createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });

    const docId = req.query.docId as string | undefined;
    const roleMap: Map<string, string> = new Map();
    if (docId) {
      const doc = await prisma.document.findUnique({ where: { id: docId }, select: { status: true } });
      if (doc && doc.status === 1) {
        const perms = await prisma.permission.findMany({ where: { documentId: docId } });
        perms.forEach(p => roleMap.set(p.userId, p.role));
      }
    }

    const roles = await (await import('../services/permissions')).getAllRoles();
    const roleInfoMap = new Map(roles.map(r => [r.name, r]));

    res.json({
      users: users.map(u => {
        const role = roleMap.get(u.id) || null;
        const roleInfo = role ? roleInfoMap.get(role) : null;
        return {
          id: u.id, username: u.username, displayName: u.displayName, email: u.email,
          employeeId: u.employeeId || '', department: u.department || '',
          systemRole: u.systemRole,
          createdAt: u.createdAt,
          role,
          roleLabel: roleInfo?.label || null,
          roleColor: roleInfo?.color || null,
        };
      }),
      total: users.length,
    });
  } catch (err) { next(err); }
});

// Batch import members (CSV or XLSX: factory, name, employeeId)
router.post('/import', authMiddleware, uploadRateLimit, upload.single('file'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    if (!(await isSuperAdmin(user.id))) return res.status(403).json({ error: '仅超级管理员可批量导入成员' });
    if (!req.file) return res.status(400).json({ error: '请上传文件' });

    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const ext = (originalName.split('.').pop() || '').toLowerCase();

    const isZip = req.file.buffer.length >= 4
      && req.file.buffer[0] === 0x50 && req.file.buffer[1] === 0x4B
      && (req.file.buffer[2] === 0x03 || req.file.buffer[2] === 0x05 || req.file.buffer[2] === 0x07);

    let rows: string[][];
    if (isZip || ext === 'xlsx' || ext === 'xls') {
      if (!isZip && ext === 'xls') return res.status(400).json({ error: '暂不支持旧版 .xls，请另存为 .xlsx 或 .csv 后导入' });
      rows = await parseXlsx(req.file.buffer as any);
    } else if (ext === 'csv' || ext === 'txt' || ext === 'tsv') {
      const text = decodeText(req.file.buffer);
      rows = parseDelimited(text);
    } else {
      const text = decodeText(req.file.buffer);
      rows = parseDelimited(text);
      if (rows.length <= 1) {
        return res.status(400).json({ error: `无法识别的文件格式 .${ext}，请上传 .xlsx 或 .csv` });
      }
    }

    rows = rows.filter(r => r.some(v => v && String(v).trim() !== ''));
    if (rows.length === 0) return res.status(400).json({ error: '文件内容为空' });

    if (rows.length > MAX_USER_IMPORT_ROWS + 1) {
      rows = rows.slice(0, MAX_USER_IMPORT_ROWS + 1);
    }

    let startIdx = 0;
    const first = rows[0].map(v => (v || '').trim());
    const HEADER_KEYWORDS = ['厂别', '部门', '科室', '姓名', '名字', '工卡', '工号', '工牌', '员工编号'];
    const isHeader = first.some(cell => HEADER_KEYWORDS.some(kw => cell.includes(kw)));
    if (isHeader) startIdx = 1;

    const prisma = getPrisma();
    const added: string[] = [];
    const updated: string[] = [];
    const skipped: string[] = [];
    const createdCredentials: { employeeId: string; name: string; initialPassword: string }[] = [];
    const errors: { row: number; reason: string; content?: string }[] = [];

    for (let i = startIdx; i < rows.length; i++) {
      const row = rows[i].map(v => (v || '').trim());
      const department = row[0] || '';
      const name = row[1] || '';
      const employeeId = row[2] || '';

      if (department && !isValidFactory(department)) {
        errors.push({ row: i + 1, reason: '厂别无效（可选：' + FACTORIES.join(' / ') + '）', content: row.join(',') });
        continue;
      }

      if (!name || !employeeId) {
        errors.push({ row: i + 1, reason: !name && !employeeId ? '姓名和工卡号都为空' : (!name ? '姓名为空' : '工卡号为空'), content: row.join(',') });
        continue;
      }

      const existing = await prisma.user.findFirst({
        where: { OR: [{ employeeId }, { username: employeeId }] },
      });

      if (existing) {
        await prisma.user.update({
          where: { id: existing.id },
          data: { displayName: name, department, employeeId },
        });
        updated.push(name);
      } else {
        const username = employeeId;
        const email = employeeId.toLowerCase() + '@collabdocs.local';
        const initialPassword = crypto.randomBytes(9).toString('base64url');
        const passwordHash = await bcrypt.hash(initialPassword, 10);
        try {
          await prisma.user.create({
            data: {
              username,
              email,
              employeeId,
              department,
              displayName: name,
              passwordHash,
              systemRole: 'user',
              mustChangePassword: true,
              status: 1,
            },
          });
          added.push(name);
          createdCredentials.push({ employeeId, name, initialPassword });
        } catch (e: any) {
          errors.push({ row: i + 1, reason: e.message?.includes('Unique') ? '工卡号重复' : '创建失败' });
        }
      }
    }

    const jsonTotal = await exportUsersToJson();

    res.json({
      message: `导入完成：新增 ${added.length} 人，更新 ${updated.length} 人，跳过 ${skipped.length} 人，失败 ${errors.length} 条`,
      addedCount: added.length,
      updatedCount: updated.length,
      skippedCount: skipped.length,
      errorCount: errors.length,
      added,
      updated,
      createdCredentials,
      errors: errors.slice(0, 10),
      totalRows: rows.length - startIdx,
      jsonBackupTotal: jsonTotal,
    });
  } catch (err) { next(err); }
});

function decodeText(buffer: Buffer): string {
  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
    return buffer.slice(2).toString('utf16le').replace(/\u0000/g, '');
  }
  if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
    const swapped = Buffer.allocUnsafe(buffer.length - 2);
    for (let i = 2; i < buffer.length; i += 2) {
      swapped[i - 2] = buffer[i + 1];
      swapped[i - 1] = buffer[i];
    }
    return swapped.toString('utf16le').replace(/\u0000/g, '');
  }
  let nulCount = 0;
  const sampleLen = Math.min(buffer.length, 65536);
  for (let i = 0; i < sampleLen; i++) {
    if (buffer[i] === 0x00) nulCount++;
  }
  const nulRatio = buffer.length > 0 ? nulCount / sampleLen : 0;
  if (nulCount >= 3 && nulRatio > 0.08) {
    const b = (buffer.length % 2 === 1) ? buffer.slice(0, buffer.length - 1) : buffer;
    return b.toString('utf16le').replace(/\u0000/g, '');
  }
  if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
    return buffer.toString('utf-8').replace(/^\uFEFF/, '');
  }
  const utf8 = buffer.toString('utf-8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try {
    return iconv.decode(buffer as any, 'gbk');
  } catch {
    return utf8;
  }
}

function parseDelimited(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let best: string[][] = [];
  let bestScore = 0;
  for (const delim of [',', '\t', ';']) {
    const rows = parseCSV(text, delim);
    if (rows.length === 0) continue;
    const colCounts = rows.slice(0, 20).map(r => r.length);
    const median = colCounts.sort((a, b) => a - b)[Math.floor(colCounts.length / 2)];
    if (median >= 3) {
      const score = rows.filter(r => r.length === median).length;
      if (score > bestScore) { bestScore = score; best = rows; }
    }
  }
  return bestScore > 0 ? best : parseCSV(text, ',');
}

async function parseXlsx(buffer: Buffer): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any);
  const sheet = wb.worksheets[0];
  if (!sheet) return [];
  const rows: string[][] = [];
  sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    if (rowNumber > MAX_USER_IMPORT_ROWS + 1 || rows.length >= MAX_USER_IMPORT_ROWS + 1) return;
    const values: string[] = [];
    const colLimit = Math.min(Math.max(row.cellCount, 3), MAX_USER_IMPORT_COLS);
    for (let c = 1; c <= colLimit; c++) {
      const v: any = row.getCell(c).value;
      if (v === null || v === undefined) values.push('');
      else if (v instanceof Date) values.push(v.toISOString().slice(0, 10));
      else if (typeof v === 'object') values.push(String(v.result ?? v.text ?? JSON.stringify(v)));
      else values.push(String(v));
    }
    rows.push(values);
  });
  return rows;
}

function parseCSV(text: string, delim: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const nx = text[i + 1];
    if (ch === '"') {
      if (inQ && nx === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === delim && !inQ) {
      row.push(cur); cur = '';
    } else if ((ch === '\n' || ch === '\r') && !inQ) {
      if (ch === '\r' && nx === '\n') i++;
      row.push(cur); cur = '';
      rows.push(row); row = [];
    } else {
      cur += ch;
    }
  }
  if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row); }
  return rows;
}

// Update user profile / password (increments tokenVersion on password or systemRole change)
router.patch('/:id', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const operator = (req as any).user as AuthenticatedUser;
    if (!(await isManagerLevel(operator.id))) return res.status(403).json({ error: '仅超管/管理员可修改人员信息' });

    const prisma = getPrisma();
    const target = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!target) return res.status(404).json({ error: '用户不存在' });

    if (target.systemRole === 'superadmin') {
      return res.status(403).json({ error: '超管账号信息不可修改' });
    }
    const operatorIsSuper = await isSuperAdmin(operator.id);
    if (target.systemRole === 'manager' && !operatorIsSuper) {
      return res.status(403).json({ error: '管理员不能修改其他管理员的信息' });
    }

    const body = req.body || {};
    const data: any = {};

    if (body.department !== undefined) {
      const dept = String(body.department || '').trim();
      if (!isValidFactory(dept)) return res.status(400).json({ error: '厂别不正确，可选：' + FACTORIES.join(' / ') });
      data.department = dept;
    }
    if (body.displayName !== undefined) {
      const name = String(body.displayName || '').trim();
      if (!name) return res.status(400).json({ error: '姓名不能为空' });
      data.displayName = name.slice(0, 50);
    }
    if (body.employeeId !== undefined) {
      const emp = String(body.employeeId || '').trim();
      if (!emp) return res.status(400).json({ error: '工卡号不能为空' });
      const dup = await prisma.user.findFirst({
        where: { id: { not: target.id }, OR: [{ employeeId: emp }, { username: emp }] },
      });
      if (dup) return res.status(400).json({ error: '工卡号「' + emp + '」已被其他人员使用' });
      data.employeeId = emp;
      if (target.username === target.employeeId) data.username = emp;
    }
    if (body.password !== undefined && String(body.password).trim()) {
      const pw = String(body.password);
      if (pw.length < 6 || pw.length > 64) return res.status(400).json({ error: '密码长度需为 6-64 位' });
      data.passwordHash = await bcrypt.hash(pw, 10);
      data.tokenVersion = { increment: 1 };
    }
    if (body.systemRole !== undefined) {
      if (!operatorIsSuper) return res.status(403).json({ error: '仅超级管理员可调整系统角色' });
      if (!['user', 'manager'].includes(String(body.systemRole))) {
        return res.status(400).json({ error: '无效的系统角色' });
      }
      data.systemRole = String(body.systemRole);
      data.tokenVersion = { increment: 1 };
    }

    if (Object.keys(data).length === 0) return res.status(400).json({ error: '没有需要更新的内容' });

    await prisma.user.update({ where: { id: target.id }, data });
    await exportUsersToJson();
    res.json({ message: '个人信息已更新' });
  } catch (err) { next(err); }
});

// Delete user and associated records
router.delete('/:id', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const operator = (req as any).user as AuthenticatedUser;
    if (!(await isManagerLevel(operator.id))) return res.status(403).json({ error: '仅超级管理员/管理员可删除人员' });

    const prisma = getPrisma();
    const target = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!target) return res.status(404).json({ error: '用户不存在' });

    if (target.id === operator.id) return res.status(403).json({ error: '不能删除自己' });
    if (target.systemRole === 'superadmin') {
      return res.status(403).json({ error: '超级管理员账号不可删除' });
    }
    if (target.systemRole === 'manager' && !(await isSuperAdmin(operator.id))) {
      return res.status(403).json({ error: '管理员不能删除其他管理员/超管' });
    }

    await prisma.permission.deleteMany({ where: { userId: target.id } });
    await prisma.collaborationSession.deleteMany({ where: { userId: target.id } });
    await prisma.comment.deleteMany({ where: { authorId: target.id } });
    await prisma.operationLog.deleteMany({ where: { userId: target.id } });
    await prisma.documentVersion.deleteMany({ where: { createdBy: target.id } });
    const ownedDocs = await prisma.document.findMany({ where: { ownerId: target.id }, select: { id: true } });
    for (const d of ownedDocs) {
      await prisma.permission.deleteMany({ where: { documentId: d.id } });
      await prisma.operationLog.deleteMany({ where: { documentId: d.id } });
      await prisma.collaborationSession.deleteMany({ where: { documentId: d.id } });
      await prisma.comment.deleteMany({ where: { documentId: d.id } });
      await prisma.documentVersion.deleteMany({ where: { documentId: d.id } });
      await prisma.document.delete({ where: { id: d.id } });
    }
    await prisma.user.delete({ where: { id: target.id } });

    await exportUsersToJson();
    res.json({ message: `人员「${target.displayName || target.username}」已删除` });
  } catch (err) { next(err); }
});

export { router as userRoutes };
