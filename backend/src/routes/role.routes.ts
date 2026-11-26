import { Router, Request, Response, NextFunction } from 'express';
import { getPrisma } from '../config/database';
import { authMiddleware } from './auth.routes';
import {
  PERMISSION_CATALOG, getAllRoles, invalidateRoleCache,
} from '../services/permissions';

const router = Router();

// Check explicit system-level superadmin flag (never inferred from displayName or document-local roles)
async function isSuperAdmin(userId: string): Promise<boolean> {
  const prisma = getPrisma();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { status: true, systemRole: true },
  });
  return !!user && user.status === 1 && user.systemRole === 'superadmin';
}

// Check system-level manager or superadmin
async function isManagerLevel(userId: string): Promise<boolean> {
  const prisma = getPrisma();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { status: true, systemRole: true },
  });
  return !!user && user.status === 1 && (user.systemRole === 'superadmin' || user.systemRole === 'manager');
}

// Permission catalog for role editor UI
router.get('/catalog', authMiddleware, (_req: Request, res: Response) => {
  res.json({ catalog: PERMISSION_CATALOG });
});

// List all roles
router.get('/', authMiddleware, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const roles = await getAllRoles();
    res.json({ roles });
  } catch (err) { next(err); }
});

// Create custom role (superadmin only)
router.post('/', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user;
    if (!(await isSuperAdmin(user.id))) return res.status(403).json({ error: '仅超级管理员可创建角色' });

    const { name, label, color, description, permissions } = req.body;
    if (!name || !/^[a-zA-Z0-9_-]{1,30}$/.test(name)) return res.status(400).json({ error: '角色名仅支持字母数字下划线，最长30字符' });

    const existing = await getPrisma().role.findUnique({ where: { name } });
    if (existing) return res.status(409).json({ error: '角色已存在' });

    const clean: Record<string, boolean> = {};
    for (const key of Object.keys(PERMISSION_CATALOG)) {
      clean[key] = permissions?.[key] === true;
    }

    await getPrisma().role.create({
      data: {
        name, label: label || name, color: color || '#1890ff',
        description: description || '', permissions: JSON.stringify(clean), isSystem: false,
      },
    });
    invalidateRoleCache();
    res.status(201).json({ message: `角色 ${label || name} 创建成功` });
  } catch (err) { next(err); }
});

// Update custom role (superadmin only)
router.put('/:name', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user;
    if (!(await isSuperAdmin(user.id))) return res.status(403).json({ error: '仅超级管理员可修改角色' });

    const { name } = req.params;
    const role = await getPrisma().role.findUnique({ where: { name } });
    if (!role) return res.status(404).json({ error: '角色不存在' });
    if (role.isSystem) return res.status(403).json({ error: '系统内置角色不可修改' });

    const { label, color, description, permissions } = req.body;
    const clean: Record<string, boolean> = {};
    for (const key of Object.keys(PERMISSION_CATALOG)) {
      clean[key] = permissions?.[key] === true;
    }

    await getPrisma().role.update({
      where: { name },
      data: {
        label: label || role.label,
        color: color || role.color,
        description: description ?? role.description,
        permissions: JSON.stringify(clean),
      },
    });
    invalidateRoleCache();
    res.json({ message: '角色已更新' });
  } catch (err) { next(err); }
});

// Delete custom role (superadmin only)
router.delete('/:name', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = (req as any).user;
    if (!(await isSuperAdmin(user.id))) return res.status(403).json({ error: '仅超级管理员可删除角色' });

    const { name } = req.params;
    const role = await getPrisma().role.findUnique({ where: { name } });
    if (!role) return res.status(404).json({ error: '角色不存在' });
    if (role.isSystem) return res.status(403).json({ error: '系统内置角色不可删除' });

    const inUse = await getPrisma().permission.count({ where: { role: name } });
    if (inUse > 0) return res.status(409).json({ error: `该角色正被 ${inUse} 个成员使用，请先调整成员角色` });

    await getPrisma().role.delete({ where: { name } });
    invalidateRoleCache();
    res.json({ message: '角色已删除' });
  } catch (err) { next(err); }
});

export { isSuperAdmin, isManagerLevel };
export { router as roleRoutes };
