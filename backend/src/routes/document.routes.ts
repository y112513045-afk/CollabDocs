import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { getPrisma } from '../config/database';
import { authMiddleware, AuthenticatedUser } from './auth.routes';
import {
  resolveDocPermission, hasDocPermission, hasGlobalPermission,
  OP_TO_PERMISSION, getAllRoles, isDocVisible,
} from '../services/permissions';
import { isSuperAdmin, isManagerLevel } from './role.routes';
import { isFactoryColumn } from '../services/taskScheduler';
import { isValidFactory } from '../config/factories';
import { uploadRateLimit } from '../middleware/rateLimit';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

const MAX_IMPORT_ROWS = 10000;
const MAX_IMPORT_COLS = 256;

function isNonNegInt(v: any): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isScalarCellValue(v: any): boolean {
  return v === null || v === undefined || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function isSystemOrDocAdmin(user: AuthenticatedUser, resolvedRole: string | null): boolean {
  return user.systemRole === 'superadmin' || resolvedRole === 'admin';
}

function getValidUserFactory(user: AuthenticatedUser): string {
  const f = String(user.department || '').trim();
  return isValidFactory(f) ? f : '';
}

function filterLogsByFactory(logs: any[], rows: any[], f0: string | null, myFactory: string): any[] {
  if (!f0 || !myFactory) return [];
  return (logs || []).filter((l: any) => {
    if (!l || l.action !== 'cell-update' || !l.details || typeof l.details.row !== 'number') return false;
    const r = rows[l.details.row - 1];
    return !!r && String(r[f0] ?? '').trim() === myFactory;
  });
}

function cellText(v: any): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

// List active documents visible to current user (explicit ownership or permission only)
router.get('/', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const docs = await getPrisma().document.findMany({
      where: {
        status: 1,
        OR: [
          { ownerId: user.id },
          { permissions: { some: { userId: user.id } } },
        ],
      },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true, title: true, docType: true, status: true,
        ownerId: true, createdAt: true, updatedAt: true, settings: true,
        owner: { select: { displayName: true, username: true } },
        permissions: { where: { userId: user.id }, select: { role: true } },
        _count: { select: { sessions: true } },
      },
    });
    res.json({
      documents: docs.map(d => {
        let myRole: string | null = d.permissions[0]?.role || null;
        if (d.ownerId === user.id) myRole = 'admin';
        let rowCount = 0;
        let colCount = 0;
        try {
          const s = d.settings ? JSON.parse(d.settings) : {};
          rowCount = (s.rows && s.rows.length) || 0;
          colCount = (s.columns && s.columns.length) || 0;
        } catch {}
        return {
          id: d.id, title: d.title, docType: d.docType, status: d.status,
          ownerId: d.ownerId, owner: d.owner?.displayName,
          createdAt: d.createdAt, updatedAt: d.updatedAt,
          myRole,
          rowCount, colCount,
          onlineCount: d._count?.sessions || 0,
        };
      }),
      total: docs.length,
    });
  } catch (err) { next(err); }
});

// Get active document details with fail-closed factory isolation
router.get('/:id', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const doc = await getPrisma().document.findUnique({
      where: { id: req.params.id },
      include: {
        permissions: { select: { userId: true, role: true } },
        owner: { select: { username: true, displayName: true } },
      },
    });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const visible = await isDocVisible(user.id, doc.id);
    if (!visible) return res.status(403).json({ error: '无权访问' });

    let data: any = null;
    try { data = doc.settings ? JSON.parse(doc.settings) : null; } catch {}

    const resolved = await resolveDocPermission(user.id, doc.id);
    if (data && Array.isArray(data.columns) && Array.isArray(data.rows)) {
      const origRows = data.rows;
      data.rowTotal = origRows.length;
      const isSuper = isSystemOrDocAdmin(user, resolved.role);
      if (!isSuper && isFactoryColumn(data.columns, origRows)) {
        const myFactory = getValidUserFactory(user);
        const field = data.columns[0].field;
        if (!myFactory) {
          data.rows = [];
          data.rowReal = [];
          data.logs = [];
        } else {
          const filtered: any[] = [];
          const rowReal: number[] = [];
          origRows.forEach((r: any, i: number) => {
            if (String(r?.[field] ?? '').trim() === myFactory) {
              filtered.push(r);
              rowReal.push(i);
            }
          });
          data.rows = filtered;
          data.rowReal = rowReal;
          if (Array.isArray(data.logs)) {
            data.logs = filterLogsByFactory(data.logs, origRows, field, myFactory);
          }
        }
      }
    }

    res.json({
      id: doc.id, title: doc.title, ownerId: doc.ownerId, docType: doc.docType,
      status: doc.status, createdAt: doc.createdAt, updatedAt: doc.updatedAt,
      data,
      permissions: doc.permissions,
      myRole: resolved.role,
      myPermissions: resolved.permissions || {},
    });
  } catch (err) { next(err); }
});

// Get current user's permissions on active document
router.get('/:id/my-permissions', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const doc = await getPrisma().document.findUnique({ where: { id: req.params.id }, select: { status: true } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const resolved = await resolveDocPermission(user.id, req.params.id);
    if (!resolved.role) return res.status(403).json({ error: '无权访问此文档' });
    const roleInfo = await getAllRoles().then(roles => roles.find(r => r.name === resolved.role));
    res.json({
      documentId: req.params.id,
      role: resolved.role,
      roleLabel: roleInfo?.label || resolved.role,
      roleColor: roleInfo?.color || '#1890ff',
      permissions: resolved.permissions,
    });
  } catch (err) { next(err); }
});

// Create document
router.post('/', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const title = typeof req.body.title === 'string' && req.body.title.trim() ? req.body.title.trim() : '未命名文档';
    const doc = await getPrisma().document.create({
      data: {
        title,
        ownerId: user.id,
        docType: req.body.docType || 'spreadsheet',
        status: 1,
        settings: JSON.stringify({ name: title, columns: [], rows: [], logs: [], lockedCols: [] }),
      },
    });
    await getPrisma().permission.create({
      data: { documentId: doc.id, userId: user.id, role: 'admin' },
    });
    res.status(201).json({ message: '创建成功', document: doc });
  } catch (err) { next(err); }
});

// Full document update with strict authorization, factory row merge, lock & structure enforcement
router.put('/:id', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const doc = await getPrisma().document.findUnique({ where: { id: req.params.id } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const resolved = await resolveDocPermission(user.id, req.params.id);
    if (!resolved.role || !resolved.permissions) {
      return res.status(403).json({ error: '无权访问此文档' });
    }

    const updateData: any = {};
    if (req.body.title !== undefined && String(req.body.title) !== doc.title) {
      const canRenameTitle = resolved.role === 'admin' || resolved.role === 'manager' || resolved.permissions['field-rename'] === true;
      if (!canRenameTitle) return res.status(403).json({ error: '权限不足：无权修改文档标题' });
      updateData.title = String(req.body.title);
    }

    if (req.body.data !== undefined) {
      if (resolved.permissions['cell-edit'] !== true) {
        return res.status(403).json({ error: '权限不足：没有编辑内容的权限' });
      }
      const incoming = req.body.data;
      if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming) || !Array.isArray(incoming.columns) || !Array.isArray(incoming.rows)) {
        return res.status(400).json({ error: '无效的表格数据结构' });
      }

      for (const col of incoming.columns) {
        if (!col || typeof col !== 'object' || typeof col.field !== 'string' || !col.field) {
          return res.status(400).json({ error: '列定义无效' });
        }
      }
      for (const row of incoming.rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          return res.status(400).json({ error: '行数据必须是有效对象' });
        }
        for (const v of Object.values(row)) {
          if (!isScalarCellValue(v)) {
            return res.status(400).json({ error: '单元格仅支持文本、数字或布尔值' });
          }
        }
      }

      let oldData: any = { columns: [], rows: [], logs: [], lockedCols: [] };
      try { oldData = doc.settings ? JSON.parse(doc.settings) : oldData; } catch {}
      const oldCols: any[] = Array.isArray(oldData.columns) ? oldData.columns : [];
      const oldRows: any[] = Array.isArray(oldData.rows) ? oldData.rows : [];
      const lockedCols: string[] = Array.isArray(oldData.lockedCols) ? oldData.lockedCols : [];
      const newCols: any[] = incoming.columns;
      const newRows: any[] = incoming.rows;

      const oldColMap = new Map(oldCols.map(c => [c.field, c]));
      const newColFields = new Set(newCols.map(c => c.field));

      const hasAddedCols = newCols.some(nc => !oldColMap.has(nc.field));
      if (hasAddedCols && resolved.permissions['col-add'] !== true) {
        return res.status(403).json({ error: '权限不足：没有添加列的权限' });
      }
      const hasDeletedCols = oldCols.some(oc => !newColFields.has(oc.field));
      if (hasDeletedCols && resolved.permissions['col-delete'] !== true) {
        return res.status(403).json({ error: '权限不足：没有删除列的权限' });
      }

      for (const nc of newCols) {
        const oc = oldColMap.get(nc.field);
        if (oc && String(nc.name) !== String(oc.name)) {
          if (lockedCols.includes(nc.field)) {
            return res.status(403).json({ error: `字段「${oc.name}」已被锁定，无法重命名` });
          }
          if (resolved.permissions['field-rename'] !== true) {
            return res.status(403).json({ error: '权限不足：没有重命名字段的权限' });
          }
        }
      }

      const isSuper = isSystemOrDocAdmin(user, resolved.role);
      const oldFactoryCol = isFactoryColumn(oldCols, oldRows);
      let finalRows = newRows;

      if (!isSuper && oldFactoryCol) {
        const myFactory = getValidUserFactory(user);
        if (!myFactory) return res.status(403).json({ error: '未分配有效厂别，无法保存厂别表' });

        const f0 = oldCols[0].field;
        if (!newCols.length || newCols[0].field !== f0 || String(newCols[0].name) !== String(oldCols[0].name)) {
          return res.status(403).json({ error: '厂别列不可移动、删除或重命名' });
        }

        for (const r of newRows) {
          if (String(r[f0] ?? '').trim() !== myFactory) {
            return res.status(403).json({ error: '只能保存本厂别的行' });
          }
        }

        const oldMyRows = oldRows.filter(r => r && String(r[f0] ?? '').trim() === myFactory);
        if (newRows.length > oldMyRows.length && resolved.permissions['row-add'] !== true) {
          return res.status(403).json({ error: '权限不足：没有添加行的权限' });
        }
        if (newRows.length < oldMyRows.length && resolved.permissions['row-delete'] !== true) {
          return res.status(403).json({ error: '权限不足：没有删除行的权限' });
        }

        // Enforce locked column cell immutability on visible rows
        for (const lf of lockedCols) {
          for (let i = 0; i < newRows.length; i++) {
            const oldVal = oldMyRows[i] ? (oldMyRows[i][lf] ?? '') : '';
            const newVal = newRows[i][lf] ?? '';
            if (String(newVal) !== String(oldVal)) {
              return res.status(403).json({ error: '锁定字段的内容不可修改' });
            }
          }
        }

        // Merge factory-scoped rows back into full table without touching other factories
        const merged: any[] = [];
        let cursor = 0;
        for (const orig of oldRows) {
          if (orig && String(orig[f0] ?? '').trim() === myFactory) {
            if (cursor < newRows.length) merged.push(newRows[cursor++]);
          } else {
            merged.push(orig);
          }
        }
        while (cursor < newRows.length) merged.push(newRows[cursor++]);
        finalRows = merged;
      } else {
        if (newRows.length > oldRows.length && resolved.permissions['row-add'] !== true) {
          return res.status(403).json({ error: '权限不足：没有添加行的权限' });
        }
        if (newRows.length < oldRows.length && resolved.permissions['row-delete'] !== true) {
          return res.status(403).json({ error: '权限不足：没有删除行的权限' });
        }
        for (const lf of lockedCols) {
          for (let i = 0; i < newRows.length; i++) {
            const oldVal = oldRows[i] ? (oldRows[i][lf] ?? '') : '';
            const newVal = newRows[i][lf] ?? '';
            if (String(newVal) !== String(oldVal)) {
              return res.status(403).json({ error: '锁定字段的内容不可修改' });
            }
          }
        }
      }

      const persistedData = {
        ...incoming,
        columns: newCols,
        rows: finalRows,
        // Always preserve server-authoritative lockedCols and logs
        lockedCols,
        logs: Array.isArray(oldData.logs) ? oldData.logs : [],
      };
      updateData.settings = JSON.stringify(persistedData);
    }

    if (Object.keys(updateData).length === 0) {
      return res.json({
        message: '更新成功',
        document: { id: doc.id, title: doc.title, docType: doc.docType, status: doc.status, updatedAt: doc.updatedAt },
      });
    }

    const updated = await getPrisma().document.update({
      where: { id: req.params.id },
      data: updateData,
      select: { id: true, title: true, docType: true, status: true, updatedAt: true },
    });
    res.json({ message: '更新成功', document: updated });
  } catch (err) { next(err); }
});

// Granular PATCH operation on active document
router.patch('/:id/data', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { id } = req.params;
    const user = (req as any).user as AuthenticatedUser;
    const { operation } = req.body || {};
    if (!operation?.type) return res.status(400).json({ error: '缺少操作类型' });

    const prisma = getPrisma();
    const doc = await prisma.document.findUnique({ where: { id } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const requiredPerm = OP_TO_PERMISSION[operation.type];
    if (!requiredPerm) return res.status(400).json({ error: '未知操作: ' + operation.type });

    const resolved = await resolveDocPermission(user.id, id);
    if (!resolved.role || !resolved.permissions || resolved.permissions[requiredPerm] !== true) {
      return res.status(403).json({ error: `权限不足：该操作需要「${requiredPerm}」权限（当前角色: ${resolved.role || '无'}）` });
    }

    let data: any;
    try { data = doc.settings ? JSON.parse(doc.settings) : { columns: [], rows: [] }; } catch { data = { columns: [], rows: [] }; }
    if (!Array.isArray(data.columns)) data.columns = [];
    if (!Array.isArray(data.rows)) data.rows = [];

    const payload = operation.payload || {};

    // Strict canonical non-negative integer index checks before any factory/lock validation
    if (operation.type === 'cell-update') {
      if (!isNonNegInt(payload.row) || payload.row >= data.rows.length || !isNonNegInt(payload.col) || payload.col >= data.columns.length) {
        return res.status(400).json({ error: '无效的单元格行列索引' });
      }
      if (!isScalarCellValue(payload.newValue)) {
        return res.status(400).json({ error: '单元格仅支持标量文本或数字' });
      }
    } else if (operation.type === 'row-add') {
      if (payload.index !== undefined && (!isNonNegInt(payload.index) || payload.index > data.rows.length)) {
        return res.status(400).json({ error: '无效的插入行索引' });
      }
    } else if (operation.type === 'row-delete') {
      if (!isNonNegInt(payload.rowIndex) || payload.rowIndex >= data.rows.length) {
        return res.status(400).json({ error: '无效的删除行索引' });
      }
    } else if (operation.type === 'col-add') {
      if (payload.colIndex !== undefined && (!isNonNegInt(payload.colIndex) || payload.colIndex > data.columns.length)) {
        return res.status(400).json({ error: '无效的插入列索引' });
      }
    } else if (operation.type === 'col-delete' || operation.type === 'field-rename' || operation.type === 'col-lock') {
      if (!isNonNegInt(payload.colIndex) || payload.colIndex >= data.columns.length) {
        return res.status(400).json({ error: '无效的列索引' });
      }
    }

    // Fail-closed factory isolation on write side
    const isSuper = isSystemOrDocAdmin(user, resolved.role);
    const factoryCol = isFactoryColumn(data.columns, data.rows);
    const myFactory = getValidUserFactory(user);
    if (!isSuper && factoryCol) {
      if (!myFactory) return res.status(403).json({ error: '未分配有效厂别，无法操作厂别表' });
      const f0 = data.columns[0].field;
      if (operation.type === 'cell-update') {
        if (payload.col === 0) return res.status(403).json({ error: '厂别列不可修改' });
        if (String(data.rows[payload.row]?.[f0] ?? '').trim() !== myFactory) {
          return res.status(403).json({ error: '只能编辑本厂别的行' });
        }
      } else if (operation.type === 'row-delete') {
        if (String(data.rows[payload.rowIndex]?.[f0] ?? '').trim() !== myFactory) {
          return res.status(403).json({ error: '只能删除本厂别的行' });
        }
      } else if (operation.type === 'col-add' || operation.type === 'col-delete' || operation.type === 'field-rename') {
        const ci = payload.colIndex ?? data.columns.length;
        if (ci === 0) return res.status(403).json({ error: '厂别列不可新增在其左侧/删除/重命名' });
      }
    }

    let oldCellValue: any = null;
    if (operation.type === 'cell-update') {
      const f = data.columns[payload.col]?.field;
      oldCellValue = (data.rows[payload.row] && f) ? data.rows[payload.row][f] : '';
    }

    switch (operation.type) {
      case 'cell-update': {
        const { row, col, expectedValue } = payload;
        const normalizedVal = payload.newValue == null ? '' : String(payload.newValue);
        const locked = data.lockedCols || [];
        if (data.columns[col] && locked.includes(data.columns[col].field)) {
          return res.status(403).json({ error: `字段「${data.columns[col].name}」已被锁定，无法编辑内容` });
        }
        if (expectedValue !== undefined) {
          const current = data.rows[row][data.columns[col].field];
          if (String(current == null ? '' : current) !== String(expectedValue == null ? '' : expectedValue)) {
            return res.status(409).json({ error: '该单元格已被他人修改', currentValue: current == null ? '' : current });
          }
        }
        data.rows[row][data.columns[col].field] = normalizedVal;
        break;
      }
      case 'row-add': {
        const at = payload.index ?? data.rows.length;
        const nr: any = {};
        data.columns.forEach((c: any) => nr[c.field] = '');
        if (!isSuper && factoryCol && myFactory) nr[data.columns[0].field] = myFactory;
        data.rows.splice(at, 0, nr);
        break;
      }
      case 'row-delete':
        if (data.rows.length > 1) data.rows.splice(payload.rowIndex, 1);
        break;
      case 'col-add': {
        const ci = payload.colIndex ?? data.columns.length;
        const f = 'col_' + Date.now();
        data.columns.splice(ci, 0, {
          name: payload.name || `新字段${data.columns.length + 1}`, field: f, type: 'text', width: 120,
        });
        data.rows.forEach((r: any) => r[f] = '');
        break;
      }
      case 'col-delete': {
        if (data.columns.length <= 1) return res.status(400).json({ error: '至少保留一列' });
        const rf = data.columns[payload.colIndex]?.field;
        data.columns.splice(payload.colIndex, 1);
        if (rf) data.rows.forEach((r: any) => delete r[rf]);
        break;
      }
      case 'field-rename': {
        const ci = payload.colIndex;
        const locked = data.lockedCols || [];
        if (locked.includes(data.columns[ci].field)) {
          return res.status(403).json({ error: '该字段已被超管锁定，无法重命名' });
        }
        data.columns[ci].name = payload.name || data.columns[ci].name;
        break;
      }
      case 'col-lock': {
        const ci = payload.colIndex;
        if (!(await isManagerLevel(user.id))) {
          return res.status(403).json({ error: '仅超级管理员/管理员可以锁定字段' });
        }
        if (!Array.isArray(data.lockedCols)) data.lockedCols = [];
        const field = data.columns[ci].field;
        const lock = payload.locked === true;
        if (lock) {
          if (!data.lockedCols.includes(field)) data.lockedCols.push(field);
        } else {
          data.lockedCols = data.lockedCols.filter((f: string) => f !== field);
        }
        break;
      }
      default:
        return res.status(400).json({ error: '未知操作: ' + operation.type });
    }

    if (operation.type === 'row-add' || operation.type === 'row-delete') {
      if (!Array.isArray(data.logs)) data.logs = [];
      if (operation.type === 'row-add') {
        const at = payload.index ?? data.rows.length - 1;
        for (const l of (data.logs as any[])) {
          const r = l && l.details && typeof l.details.row === 'number' ? l.details.row : null;
          if (r !== null && r > at) l.details.row = r + 1;
        }
      } else {
        const ri = payload.rowIndex;
        data.logs = data.logs.filter((l: any) => {
          const r = l && l.details && typeof l.details.row === 'number' ? l.details.row : null;
          if (r === null) return true;
          if (r === ri + 1) return false;
          if (r > ri + 1) l.details.row = r - 1;
          return true;
        });
      }
    }

    const opUser = await prisma.user.findUnique({ where: { id: user.id } });
    let logDetails: any = {
      op: operation.type,
      payload,
    };
    if (operation.type === 'cell-update') {
      const normalizedVal = payload.newValue == null ? '' : String(payload.newValue);
      logDetails = {
        op: 'cell-update',
        row: payload.row + 1,
        column: payload.col + 1,
        columnName: data.columns[payload.col]?.name || '',
        oldValue: oldCellValue ?? '',
        newValue: normalizedVal,
      };
    }
    await prisma.operationLog.create({
      data: {
        documentId: id, userId: user.id,
        action: operation.type,
        ipAddress: req.ip || req.socket.remoteAddress,
        details: JSON.stringify(logDetails),
      },
    });

    if (!Array.isArray(data.logs)) data.logs = [];
    data.logs.push({
      time: new Date().toISOString(),
      user: opUser?.displayName || opUser?.username || '未知用户',
      action: operation.type,
      details: logDetails,
    });
    if (data.logs.length > 500) data.logs = data.logs.slice(-500);

    await prisma.document.update({
      where: { id },
      data: { settings: JSON.stringify(data) },
    });

    res.json({ success: true, version: Date.now() });
  } catch (err) { next(err); }
});

// Import spreadsheet with upload rate limit and bounded pre-expansion row/col parsing
router.post('/import', authMiddleware, uploadRateLimit, upload.single('file'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (!req.file) return res.status(400).json({ error: '请选择文件' });
    const user = (req as any).user as AuthenticatedUser;

    const canImport = await hasGlobalPermission(user.id, 'import');
    if (!canImport) return res.status(403).json({ error: '权限不足：没有导入文件的权限' });

    const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
    if (!['xlsx', 'xls', 'csv', 'tsv'].includes(ext)) return res.status(400).json({ error: '仅支持 .xlsx .csv .tsv' });
    if (ext === 'xls') return res.status(400).json({ error: '请将 .xls 另存为 .xlsx' });

    let rawData: string[][] = [];
    let truncated = false;

    if (ext === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(req.file.buffer as any);
      const sh = wb.worksheets[0];
      if (!sh) return res.status(400).json({ error: '文件无工作表' });

      let lastRowNum = 0;
      sh.eachRow({ includeEmpty: true }, (row, rn) => {
        if (rn > MAX_IMPORT_ROWS) {
          truncated = true;
          return;
        }
        while (lastRowNum + 1 < rn && rawData.length < MAX_IMPORT_ROWS) {
          rawData.push([]);
          lastRowNum++;
        }
        const colLimit = Math.min(row.cellCount, MAX_IMPORT_COLS);
        if (row.cellCount > MAX_IMPORT_COLS) truncated = true;
        const vals: string[] = [];
        for (let c = 1; c <= colLimit; c++) {
          const v: any = row.getCell(c).value;
          if (v === null || v === undefined) vals.push('');
          else if (v instanceof Date) vals.push(v.toISOString().slice(0, 10));
          else if (typeof v === 'object') vals.push(String(v.result ?? v.text ?? JSON.stringify(v)));
          else vals.push(String(v));
        }
        rawData.push(vals);
        lastRowNum = rn;
      });
    } else {
      rawData = parseCSV(req.file.buffer.toString('utf-8'), ext === 'csv' ? ',' : '\t');
      if (rawData.length > MAX_IMPORT_ROWS) {
        rawData = rawData.slice(0, MAX_IMPORT_ROWS);
        truncated = true;
      }
      const maxCols = rawData.reduce((m, r) => Math.max(m, r.length), 0);
      if (maxCols > MAX_IMPORT_COLS) {
        rawData = rawData.map(r => r.slice(0, MAX_IMPORT_COLS));
        truncated = true;
      }
    }

    while (rawData.length > 0 && rawData[rawData.length - 1].every(v => v === '')) rawData.pop();
    if (rawData.length < 1) return res.status(400).json({ error: '文件为空' });

    const columns = rawData[0].map((name, i) => ({
      name: String(name || `字段${i + 1}`), field: `col_${i}`, type: 'text' as const, width: 120,
    }));
    const rows = rawData.slice(1).map(row => {
      const rd: any = {};
      columns.forEach((c, ci) => rd[c.field] = row[ci] !== undefined ? String(row[ci]) : '');
      return rd;
    });

    const title = req.body.title || req.file.originalname.replace(/\.[^.]+$/, '');
    const prisma = getPrisma();
    const doc = await prisma.document.create({
      data: {
        title, ownerId: user.id, docType: 'spreadsheet', status: 1,
        settings: JSON.stringify({ name: title, columns, rows, logs: [], lockedCols: [] }),
      },
    });
    await prisma.permission.create({ data: { documentId: doc.id, userId: user.id, role: 'admin' } });

    await prisma.operationLog.create({
      data: {
        documentId: doc.id, userId: user.id, action: 'import',
        ipAddress: req.ip || req.socket.remoteAddress,
        details: JSON.stringify({ fileName: req.file.originalname, rowCount: rows.length, colCount: columns.length, truncated }),
      },
    });

    res.status(201).json({
      success: true, documentId: doc.id,
      message: `导入成功！共 ${rows.length} 行 × ${columns.length} 列${truncated ? '（超出上限已截断）' : ''}`,
      document: { id: doc.id, title: doc.title, docType: doc.docType, rowCount: rows.length, colCount: columns.length },
    });
  } catch (err) { next(err); }
});

// Soft-delete document
router.delete('/:id', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const doc = await getPrisma().document.findUnique({ where: { id: req.params.id } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });
    const can = await hasDocPermission(user.id, req.params.id, 'delete-doc');
    if (!can) return res.status(403).json({ error: '权限不足：没有删除文档的权限' });
    await getPrisma().document.update({ where: { id: req.params.id }, data: { status: 0 } });
    res.json({ success: true, message: '文档已删除' });
  } catch (err) { next(err); }
});

// Export XLSX / CSV with fail-closed factory isolation, scalar XLSX cells, and CR-safe CSV quoting
router.get('/:id/export', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const doc = await getPrisma().document.findUnique({ where: { id: req.params.id } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const can = await hasDocPermission(user.id, req.params.id, 'export');
    if (!can) return res.status(403).json({ error: '权限不足：没有导出文件的权限' });

    let data: any;
    try { data = doc.settings ? JSON.parse(doc.settings) : { columns: [], rows: [] }; } catch { data = { columns: [], rows: [] }; }
    if (!Array.isArray(data.logs)) data.logs = [];
    if (!Array.isArray(data.columns)) data.columns = [];
    if (!Array.isArray(data.rows)) data.rows = [];

    const resolvedE = await resolveDocPermission(user.id, doc.id);
    const isSuperE = isSystemOrDocAdmin(user, resolvedE.role);
    const factoryColE = isFactoryColumn(data.columns, data.rows);
    const myFactoryE = getValidUserFactory(user);
    if (!isSuperE && factoryColE && !myFactoryE) {
      return res.status(403).json({ error: '未分配有效厂别，无法导出厂别表' });
    }

    const factoryFiltered = !isSuperE && factoryColE;
    const f0E = factoryColE ? data.columns[0].field : null;
    const rowBelongs = (row: any) => !factoryFiltered || String(row?.[f0E] ?? '').trim() === myFactoryE;
    const logBelongs = (l: any) => {
      if (!factoryFiltered) return true;
      if (!l || l.action !== 'cell-update' || !l.details || typeof l.details.row !== 'number') return false;
      const r = data.rows[l.details.row - 1];
      return !!r && String(r[f0E] ?? '').trim() === myFactoryE;
    };

    const collectModified = () => {
      const out: any[] = [];
      (data.rows || []).forEach((row: any, ri: number) => {
        if (!rowBelongs(row)) return;
        const rowLogs = (data.logs || []).filter((l: any) => l.action === 'cell-update' && l.details && l.details.row === ri + 1);
        const latest = rowLogs.length > 0 ? rowLogs[rowLogs.length - 1] : null;
        if (!latest) return;
        const t = new Date(latest.time);
        const ts = (t.getMonth() + 1) + '/' + t.getDate() + ' ' + String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
        out.push({ row, ts, user: latest.user || '', sort: t.getTime() });
      });
      out.sort((a: any, b: any) => b.sort - a.sort);
      return out;
    };

    const fmt = (req.query.format as string) || 'csv';
    const actionLabels: Record<string, string> = {
      'cell-update': '编辑单元格', 'row-add': '添加行', 'row-delete': '删除行',
      'col-add': '添加列', 'col-delete': '删除列', 'field-rename': '重命名字段',
      'col-lock': '锁定字段', import: '导入文件',
    };

    if (fmt === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet('修改记录');
      const headerNames = (data.columns || []).map((c: any) => String(c.name ?? ''));
      headerNames.push('修改时间', '修改人');
      ws.addRow(headerNames);
      const modified = collectModified();
      for (const m of modified) {
        // Force scalar strings so user-controlled objects never serialize as native Excel <f> formulas
        const vals = (data.columns || []).map((c: any) => cellText(m.row?.[c.field]));
        vals.push(String(m.ts), String(m.user));
        ws.addRow(vals);
      }
      if (!modified.length) ws.addRow(['（暂无修改记录）']);

      const logWs = wb.addWorksheet('操作日志');
      logWs.addRow(['时间', '操作人', '操作类型', '变更内容']);
      data.logs.filter(logBelongs).forEach((l: any) => {
        let desc = '';
        if (l.action === 'cell-update' && l.details) {
          const d = l.details;
          desc = `第${d.row}行「${d.columnName || '第' + d.column + '列'}」: ${d.oldValue === '' ? '(空)' : cellText(d.oldValue)} → ${d.newValue === '' ? '(空)' : cellText(d.newValue)}`;
        } else if (l.details && l.details.payload) {
          desc = JSON.stringify(l.details.payload);
        }
        logWs.addRow([
          new Date(l.time).toLocaleString('zh-CN', { hour12: false }),
          String(l.user || '未知用户'),
          actionLabels[l.action] || l.action,
          String(desc),
        ]);
      });

      const buf = await wb.xlsx.writeBuffer();
      const ct = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(doc.title + '.xlsx')}`);
      res.setHeader('Content-Type', ct);
      res.send(buf);
    } else {
      const lines: string[] = [];
      // Escape formula prefixes (even after leading whitespace/CR/LF) and quote commas, quotes, CR, and LF
      const esc = (v: any) => {
        let s = cellText(v);
        if (/^[\s\t\r\n]*[=+\-@]/.test(s)) s = "'" + s;
        return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
      };
      const header = (data.columns || []).map((c: any) => c.name).concat(['修改时间', '修改人']);
      lines.push(header.map(esc).join(','));
      const modified = collectModified();
      for (const m of modified) {
        const vals = (data.columns || []).map((c: any) => esc(m.row?.[c.field])).concat([esc(m.ts), esc(m.user)]);
        lines.push(vals.join(','));
      }
      if (!modified.length) lines.push('（暂无修改记录）');

      lines.push('', '===== 操作日志 =====', '时间,操作人,操作类型,变更内容');
      data.logs.filter(logBelongs).forEach((l: any) => {
        let desc = '';
        if (l.action === 'cell-update' && l.details) {
          const d = l.details;
          desc = `第${d.row}行「${d.columnName || '第' + d.column + '列'}」: ${d.oldValue === '' ? '(空)' : cellText(d.oldValue)} → ${d.newValue === '' ? '(空)' : cellText(d.newValue)}`;
        } else if (l.details && l.details.payload) {
          desc = JSON.stringify(l.details.payload);
        }
        lines.push([
          new Date(l.time).toLocaleString('zh-CN', { hour12: false }),
          String(l.user || '未知用户'),
          actionLabels[l.action] || l.action,
          String(desc),
        ].map(esc).join(','));
      });
      const buf = Buffer.from('\uFEFF' + lines.join('\r\n'), 'utf-8');
      const ct = 'text/csv; charset=utf-8';
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(doc.title + '.csv')}`);
      res.setHeader('Content-Type', ct);
      res.send(buf);
    }
  } catch (err) { next(err); }
});

function parseCSV(text: string, delim: string): string[][] {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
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

// ====== Document member / permission routes ======
export const permissionRouter = Router({ mergeParams: true });

permissionRouter.get('/', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const doc = await getPrisma().document.findUnique({ where: { id: req.params.id }, select: { status: true } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const canView = await hasDocPermission((req as any).user.id, req.params.id, 'manage-members');
    if (!canView) return res.status(403).json({ error: '权限不足：没有查看成员列表的权限' });
    const perms = await getPrisma().permission.findMany({
      where: { documentId: req.params.id },
      include: { user: { select: { id: true, username: true, displayName: true, employeeId: true, department: true } } },
    });
    const roles = await getAllRoles();
    const roleMap = new Map(roles.map(r => [r.name, r]));
    res.json({
      members: perms.map(p => {
        const roleInfo = roleMap.get(p.role);
        return {
          userId: p.userId,
          username: p.user.displayName || p.user.username,
          loginName: p.user.username,
          employeeId: p.user.employeeId || '',
          department: p.user.department || '',
          role: p.role,
          roleLabel: roleInfo?.label || p.role,
          roleColor: roleInfo?.color || '#1890ff',
        };
      }),
    });
  } catch (err) { next(err); }
});

permissionRouter.post('/', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const { username, userId, role } = req.body;

    const doc = await getPrisma().document.findUnique({ where: { id: req.params.id }, select: { status: true, ownerId: true } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const can = await hasDocPermission(user.id, req.params.id, 'manage-members');
    if (!can) return res.status(403).json({ error: '权限不足：没有管理成员的权限' });

    const roles = await getAllRoles();
    if (!roles.some(r => r.name === role)) return res.status(400).json({ error: '无效的角色: ' + role });

    const operatorIsSuper = await isSuperAdmin(user.id);
    if ((role === 'admin' || role === 'manager') && !operatorIsSuper) {
      return res.status(403).json({ error: '仅超级管理员可以分配管理员/超管角色' });
    }

    let target = null;
    if (userId) {
      target = await getPrisma().user.findUnique({ where: { id: userId } });
    } else if (username) {
      target = await getPrisma().user.findFirst({
        where: { OR: [{ username }, { email: username }, { employeeId: username }] },
      });
    }
    if (!target) return res.status(404).json({ error: '用户不存在' });
    if (target.id === doc.ownerId) {
      return res.status(403).json({ error: '不能修改文档所有者的角色' });
    }

    const existingPerm = await getPrisma().permission.findUnique({
      where: { userId_documentId: { userId: target.id, documentId: req.params.id } },
    });
    if (existingPerm && (existingPerm.role === 'admin' || existingPerm.role === 'manager') && !operatorIsSuper) {
      return res.status(403).json({ error: '仅超级管理员可以调整管理员/超管成员的角色' });
    }

    await getPrisma().permission.upsert({
      where: { userId_documentId: { userId: target.id, documentId: req.params.id } },
      update: { role },
      create: { documentId: req.params.id, userId: target.id, role, grantedBy: user.id },
    });
    const roleInfo = roles.find(r => r.name === role);
    res.json({ message: `已设置 ${target.displayName || target.username} 为「${roleInfo?.label || role}」` });
  } catch (err) { next(err); }
});

permissionRouter.post('/batch', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const { userIds, role } = req.body;
    if (!Array.isArray(userIds) || userIds.length === 0) return res.status(400).json({ error: '请选择要配置的人员' });
    if (!role) return res.status(400).json({ error: '请选择角色' });

    const doc = await getPrisma().document.findUnique({ where: { id: req.params.id }, select: { status: true, ownerId: true } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const can = await hasDocPermission(user.id, req.params.id, 'manage-members');
    if (!can) return res.status(403).json({ error: '权限不足：没有管理成员的权限' });

    const roles = await getAllRoles();
    if (!roles.some(r => r.name === role)) return res.status(400).json({ error: '无效的角色: ' + role });
    const operatorIsSuper = await isSuperAdmin(user.id);
    if ((role === 'admin' || role === 'manager') && !operatorIsSuper) {
      return res.status(403).json({ error: '仅超级管理员可以分配管理员/超管角色' });
    }

    if (userIds.includes(user.id) && role !== 'admin' && role !== 'manager') {
      return res.status(403).json({ error: '不能通过批量操作修改自己的角色' });
    }
    if (userIds.includes(doc.ownerId)) {
      return res.status(403).json({ error: '不能修改文档所有者的角色' });
    }

    const prisma = getPrisma();
    if (!operatorIsSuper) {
      const protectedTargets = await prisma.permission.findMany({
        where: { documentId: req.params.id, userId: { in: userIds }, role: { in: ['admin', 'manager'] } },
        select: { userId: true },
      });
      if (protectedTargets.length > 0) {
        return res.status(403).json({ error: '仅超级管理员可以调整管理员/超管成员的角色' });
      }
    }

    for (const uid of userIds) {
      await prisma.permission.upsert({
        where: { userId_documentId: { userId: uid, documentId: req.params.id } },
        update: { role },
        create: { documentId: req.params.id, userId: uid, role, grantedBy: user.id },
      });
    }
    const roleInfo = roles.find(r => r.name === role);
    res.json({ message: `已为 ${userIds.length} 人配置「${roleInfo?.label || role}」角色` });
  } catch (err) { next(err); }
});

permissionRouter.delete('/:userId', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const doc = await getPrisma().document.findUnique({ where: { id: req.params.id }, select: { status: true, ownerId: true } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const can = await hasDocPermission(user.id, req.params.id, 'manage-members');
    if (!can) return res.status(403).json({ error: '权限不足：没有管理成员的权限' });
    if (req.params.userId === doc.ownerId) return res.status(403).json({ error: '不能移除文档所有者' });

    const perm = await getPrisma().permission.findUnique({
      where: { userId_documentId: { userId: req.params.userId, documentId: req.params.id } },
    });
    if (!perm) return res.status(404).json({ error: '该用户不是此文档成员' });
    if (perm.role === 'admin') return res.status(403).json({ error: '不能移除管理员' });
    if (perm.role === 'manager' && !(await isSuperAdmin(user.id))) {
      return res.status(403).json({ error: '仅超级管理员可以移除管理员成员' });
    }

    await getPrisma().permission.delete({
      where: { userId_documentId: { userId: req.params.userId, documentId: req.params.id } },
    });
    res.json({ message: '成员已移除' });
  } catch (err) { next(err); }
});

// ====== Operation logs with factory filtering ======
const LOG_ACTION_LABEL: Record<string, string> = {
  'cell-update': '编辑单元格',
  'row-add': '添加行',
  'row-delete': '删除行',
  'col-add': '添加列',
  'col-delete': '删除列',
  'field-rename': '重命名字段',
  'col-lock': '锁定字段',
  import: '导入文件',
  export: '导出文件',
};

router.get('/:id/logs', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const doc = await getPrisma().document.findUnique({ where: { id: req.params.id } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });
    if (!(await isDocVisible(user.id, req.params.id))) return res.status(403).json({ error: '无权访问' });

    const limit = Math.min(Math.max(parseInt(String(req.query.limit || '100'), 10) || 100, 1), 500);
    let docData: any = null;
    try { docData = doc.settings ? JSON.parse(doc.settings) : null; } catch {}
    const columns = docData && Array.isArray(docData.columns) ? docData.columns : [];
    const rows = docData && Array.isArray(docData.rows) ? docData.rows : [];
    const resolved = await resolveDocPermission(user.id, doc.id);
    const isSuper = isSystemOrDocAdmin(user, resolved.role);
    const factoryCol = isFactoryColumn(columns, rows);
    const myFactory = getValidUserFactory(user);
    const filterByFactory = !isSuper && factoryCol;

    if (filterByFactory && !myFactory) {
      return res.json({ logs: [], total: 0 });
    }

    const fetchTake = filterByFactory ? Math.min(limit * 5, 1000) : limit;
    const logs = await getPrisma().operationLog.findMany({
      where: { documentId: req.params.id },
      orderBy: { createdAt: 'desc' },
      take: fetchTake,
      include: { user: { select: { id: true, username: true, displayName: true } } },
    });

    const f0 = factoryCol ? columns[0].field : null;
    const mapped = logs.map(l => {
      let details: any = {};
      try { details = l.details ? JSON.parse(l.details) : {}; } catch {}
      return {
        id: String(l.id),
        time: l.createdAt,
        user: l.user?.displayName || l.user?.username || '未知用户',
        userId: l.userId,
        action: l.action,
        actionLabel: LOG_ACTION_LABEL[l.action] || l.action,
        details,
        ipAddress: l.ipAddress,
      };
    });

    const filtered = filterByFactory
      ? mapped.filter(l => {
          if (l.action !== 'cell-update' || !l.details || typeof l.details.row !== 'number') return false;
          const r = rows[l.details.row - 1];
          return !!r && String(r[f0] ?? '').trim() === myFactory;
        }).slice(0, limit)
      : mapped;

    res.json({ logs: filtered, total: filtered.length });
  } catch (err) { next(err); }
});

export { router as documentRoutes };
