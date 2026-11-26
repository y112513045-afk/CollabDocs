import { Router, Request, Response, NextFunction } from 'express';
import { authMiddleware, AuthenticatedUser } from './auth.routes';
import { getNotifications, saveNotifications } from '../services/taskStore';
import { rowPushStatus, isFactoryColumn, isPeriodColumn, buildRowLastModMap } from '../services/taskScheduler';
import { getPrisma } from '../config/database';
import { isDocVisible, resolveDocPermission } from '../services/permissions';
import { isValidFactory } from '../config/factories';

const router = Router();
router.use(authMiddleware);

// Notifications scoped to the authenticated user
router.get('/notifications', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const myId = (req as any).user.id;
    const all = getNotifications();
    const mine = all.filter(n => n.targetUserId === myId).slice().reverse().slice(0, 100);
    const unread = all.filter(n => n.targetUserId === myId && !n.read).length;
    res.json({ notifications: mine, unread });
  } catch (e) { next(e); }
});

router.post('/notifications/read', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const myId = (req as any).user.id;
    const ids = Array.isArray(req.body && req.body.ids) ? (req.body.ids as string[]) : null;
    const all = getNotifications();
    const set = ids && ids.length ? new Set(ids) : null;
    for (const n of all) {
      if (n.targetUserId !== myId) continue;
      if (!set || set.has(n.id)) n.read = true;
    }
    saveNotifications(all);
    res.json({ success: true });
  } catch (e) { next(e); }
});

router.delete('/notifications', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const myId = (req as any).user.id;
    const all = getNotifications();
    saveNotifications(all.filter(n => n.targetUserId !== myId));
    res.json({ success: true, message: '已清空' });
  } catch (e) { next(e); }
});

// Row-level schedule status (requires active document visibility + fail-closed factory isolation)
router.get('/rows', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user as AuthenticatedUser;
    const documentId = String(req.query.documentId || '');
    if (!documentId) return res.status(400).json({ error: '缺少文档' });

    const prisma = getPrisma();
    const doc = await prisma.document.findUnique({ where: { id: documentId } });
    if (!doc || doc.status !== 1) return res.status(404).json({ error: '文档不存在或已删除' });

    const visible = await isDocVisible(user.id, documentId);
    if (!visible) return res.status(403).json({ error: '无权访问此文档' });

    let data: any = null;
    try { data = doc.settings ? JSON.parse(doc.settings) : null; } catch { data = null; }
    const columns = (data && Array.isArray(data.columns) ? data.columns : []) as any[];
    const rows = (data && Array.isArray(data.rows) ? data.rows : []) as any[];
    const factoryCol = isFactoryColumn(columns, rows);
    const periodCol = isPeriodColumn(columns, rows);

    const lastModMap = buildRowLastModMap(data);
    let statuses = rows
      .map((_: any, ri: number) => rowPushStatus(data, documentId, ri, doc.createdAt, lastModMap))
      .filter(Boolean);

    const resolved = await resolveDocPermission(user.id, documentId);
    const isSuper = user.systemRole === 'superadmin' || resolved.role === 'admin';
    if (!isSuper && factoryCol) {
      const rawFactory = String(user.department || '').trim();
      const myFactory = isValidFactory(rawFactory) ? rawFactory : '';
      statuses = myFactory ? statuses.filter((s: any) => s.factory === myFactory) : [];
    }
    res.json({ factoryCol, periodCol, rows: statuses });
  } catch (e) { next(e); }
});

export { router as taskRoutes };
