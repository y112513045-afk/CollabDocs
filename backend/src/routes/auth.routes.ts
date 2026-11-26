import { Router, Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { getPrisma } from '../config/database';
import { exportUsersToJson } from '../services/userJson';
import { FACTORIES, isValidFactory } from '../config/factories';
import { JWT_SECRET, JWT_EXPIRES_IN } from '../config/jwt';

const router = Router();

export interface JwtPayload {
  id: string;
  username: string;
  tv: number;
}

export interface AuthenticatedUser {
  id: string;
  username: string;
  displayName: string;
  department: string;
  systemRole: string;
  role: string;
  mustChangePassword: boolean;
  tokenVersion: number;
}

function generateToken(user: { id: string; username: string; tokenVersion: number }) {
  return jwt.sign(
    { id: user.id, username: user.username, tv: user.tokenVersion } as JwtPayload,
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN as any }
  );
}

// Self-registration policy: disabled in production by default unless ALLOW_SELF_REGISTER=true
function allowSelfRegister(): boolean {
  if (process.env.ALLOW_SELF_REGISTER === 'true') return true;
  if (process.env.ALLOW_SELF_REGISTER === 'false') return false;
  return process.env.NODE_ENV !== 'production';
}

// Resolve effective display/session role from systemRole and active document memberships (never promote doc admin to system admin)
async function computeEffectiveGlobalRole(userId: string, systemRole: string): Promise<string> {
  if (systemRole === 'superadmin') return 'admin';
  if (systemRole === 'manager') return 'manager';
  const perms = await getPrisma().permission.findMany({
    where: { userId, document: { status: 1 } },
    select: { role: true },
  });
  if (perms.some(p => p.role === 'editor' || p.role === 'admin' || p.role === 'manager')) return 'editor';
  return 'viewer';
}

// Verify JWT against live database state (status & tokenVersion)
export async function authenticateToken(token: string) {
  const decoded = jwt.verify(token, JWT_SECRET) as JwtPayload;
  if (!decoded || typeof decoded.id !== 'string') return null;
  const user = await getPrisma().user.findUnique({
    where: { id: decoded.id },
    select: {
      id: true,
      username: true,
      displayName: true,
      department: true,
      systemRole: true,
      tokenVersion: true,
      mustChangePassword: true,
      status: true,
    },
  });
  if (!user || user.status !== 1) return null;
  const tokenTv = typeof decoded.tv === 'number' ? decoded.tv : 0;
  if (user.tokenVersion !== tokenTv) return null;
  return user;
}

// Register account (self-registration in dev, or admin-provisioned in production)
router.post('/register', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const header = req.headers.authorization;
    let callerAdmin = false;
    if (header?.startsWith('Bearer ')) {
      try {
        const caller = await authenticateToken(header.split(' ')[1]);
        if (caller && (caller.systemRole === 'superadmin' || caller.systemRole === 'manager')) {
          callerAdmin = true;
        }
      } catch {
        callerAdmin = false;
      }
    }

    if (!allowSelfRegister() && !callerAdmin) {
      return res.status(403).json({ error: '已关闭自助注册，请由管理员创建账号' });
    }

    const { username, email, password, displayName, employeeId, department, mustChangePassword } = req.body;
    if (!username || !password) return res.status(400).json({ error: '用户名和密码不能为空' });
    if (typeof password !== 'string' || password.length < 6 || password.length > 64) {
      return res.status(400).json({ error: '密码长度需为6-64位（无特殊格式要求）' });
    }
    if (department !== undefined && String(department).trim() && !isValidFactory(department)) {
      return res.status(400).json({ error: '厂别不正确，可选：' + FACTORIES.join(' / ') });
    }

    const prisma = getPrisma();
    const existing = await prisma.user.findFirst({
      where: { OR: [{ username }, ...(email ? [{ email }] : [])] },
    });
    if (existing) return res.status(409).json({ error: '用户名或邮箱已存在' });

    const passwordHash = await bcrypt.hash(password, 10);
    const finalEmployeeId = employeeId || 'U' + String(Date.now()).slice(-6);
    const requirePasswordReset = callerAdmin ? mustChangePassword !== false : false;

    const user = await prisma.user.create({
      data: {
        username,
        email: email || username + '@collabdocs.local',
        passwordHash,
        displayName: displayName || username,
        employeeId: finalEmployeeId,
        department: department ? String(department).trim() : '',
        systemRole: 'user',
        mustChangePassword: requirePasswordReset,
        status: 1,
      },
    });

    await exportUsersToJson();

    const token = generateToken(user);
    res.status(201).json({
      token,
      message: '注册成功',
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        employeeId: finalEmployeeId,
        department: user.department || '',
        role: 'viewer',
        systemRole: user.systemRole,
        mustChangePassword: user.mustChangePassword,
      },
    });
  } catch (err) { next(err); }
});

// Login
router.post('/login', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: '请输入用户名和密码' });

    const prisma = getPrisma();
    const user = await prisma.user.findFirst({
      where: { OR: [{ username }, { email: username }, { employeeId: username }] },
    });
    if (!user || user.status !== 1) return res.status(401).json({ error: '用户名或工卡号不存在' });

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) return res.status(401).json({ error: '用户名或密码错误' });

    await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });

    const role = await computeEffectiveGlobalRole(user.id, user.systemRole);
    const token = generateToken(user);

    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        role,
        systemRole: user.systemRole,
        department: user.department || '',
        mustChangePassword: user.mustChangePassword,
      },
    });
  } catch (err) { next(err); }
});

// Change own password (rotates tokenVersion to revoke all prior tokens)
router.post('/change-password', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authUser = (req as any).user as AuthenticatedUser;
    const { currentPassword, newPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
      return res.status(400).json({ error: '请输入当前密码和新密码' });
    }
    if (newPassword.length < 6 || newPassword.length > 64) {
      return res.status(400).json({ error: '新密码长度需为 6-64 位' });
    }
    if (newPassword === currentPassword) {
      return res.status(400).json({ error: '新密码不能与当前密码相同' });
    }

    const prisma = getPrisma();
    const dbUser = await prisma.user.findUnique({ where: { id: authUser.id } });
    if (!dbUser || dbUser.status !== 1) return res.status(401).json({ error: '用户不存在或已禁用' });

    const valid = await bcrypt.compare(currentPassword, dbUser.passwordHash);
    if (!valid) return res.status(401).json({ error: '当前密码错误' });

    const passwordHash = await bcrypt.hash(newPassword, 10);
    const updated = await prisma.user.update({
      where: { id: dbUser.id },
      data: {
        passwordHash,
        mustChangePassword: false,
        tokenVersion: { increment: 1 },
      },
    });

    const role = await computeEffectiveGlobalRole(updated.id, updated.systemRole);
    const token = generateToken(updated);

    res.json({
      message: '密码修改成功',
      token,
      user: {
        id: updated.id,
        username: updated.username,
        displayName: updated.displayName,
        role,
        systemRole: updated.systemRole,
        department: updated.department || '',
        mustChangePassword: updated.mustChangePassword,
      },
    });
  } catch (err) { next(err); }
});

// Get current authenticated user profile from live DB
router.get('/me', authMiddleware, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const authUser = (req as any).user as AuthenticatedUser;
    const role = await computeEffectiveGlobalRole(authUser.id, authUser.systemRole);
    res.json({
      user: {
        id: authUser.id,
        username: authUser.username,
        displayName: authUser.displayName,
        role,
        systemRole: authUser.systemRole,
        department: authUser.department || '',
        mustChangePassword: authUser.mustChangePassword,
      },
    });
  } catch (err) { next(err); }
});

// Live-DB-backed JWT authentication middleware
export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return res.status(401).json({ error: '未提供认证Token' });
  try {
    const user = await authenticateToken(header.split(' ')[1]);
    if (!user) return res.status(401).json({ error: 'Token无效或已失效' });
    (req as any).user = {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      department: user.department || '',
      systemRole: user.systemRole,
      role: user.systemRole === 'superadmin' ? 'admin' : user.systemRole === 'manager' ? 'manager' : 'user',
      mustChangePassword: user.mustChangePassword,
      tokenVersion: user.tokenVersion,
    } as AuthenticatedUser;
    next();
  } catch {
    return res.status(401).json({ error: 'Token无效或已过期' });
  }
}

export { router as authRoutes };
