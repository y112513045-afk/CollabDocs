// ============================================
// Fine-grained RBAC permission resolution
// ============================================
import { getPrisma } from '../config/database';

export const PERMISSION_CATALOG: Record<string, { label: string; group: string; desc: string }> = {
  import:           { label: '导入文件',   group: '文件管理', desc: '上传并导入 Excel/CSV 文件' },
  export:           { label: '导出文件',   group: '文件管理', desc: '导出为 CSV / Excel 文件' },
  'cell-edit':      { label: '编辑单元格', group: '内容编辑', desc: '修改已有单元格的内容' },
  'row-add':        { label: '添加行',     group: '结构修改', desc: '在表格中插入新行' },
  'row-delete':     { label: '删除行',     group: '结构修改', desc: '删除表格中的行' },
  'col-add':        { label: '添加列',     group: '结构修改', desc: '在表格中插入新列' },
  'col-delete':     { label: '删除列',     group: '结构修改', desc: '删除表格中的列' },
  'field-rename':   { label: '重命名字段', group: '结构修改', desc: '修改列名（字段名）' },
  'manage-members': { label: '管理成员',   group: '管理',     desc: '添加/移除协作者、分配角色' },
  'delete-doc':     { label: '删除文档',   group: '管理',     desc: '删除整个文档' },
};

export type PermissionKey = keyof typeof PERMISSION_CATALOG;

export interface RoleInfo {
  name: string;
  label: string;
  color: string;
  description: string;
  permissions: Record<string, boolean>;
  isSystem: boolean;
}

export const SYSTEM_ROLE_DEFS: Record<string, Omit<RoleInfo, 'isSystem'>> = {
  admin: {
    name: 'admin', label: '超级管理员', color: '#ff4d4f', description: '拥有全部权限，可配置管理员/超管',
    permissions: Object.fromEntries(Object.keys(PERMISSION_CATALOG).map(k => [k, true])) as Record<string, boolean>,
  },
  manager: {
    name: 'manager', label: '管理员', color: '#722ed1', description: '权限与超管相同，但不能配置管理员/超管',
    permissions: Object.fromEntries(Object.keys(PERMISSION_CATALOG).map(k => [k, true])) as Record<string, boolean>,
  },
  editor: {
    name: 'editor', label: '编辑者', color: '#fa8c16', description: '可编辑内容、调整表格结构、导入导出',
    permissions: {
      import: true, export: true, 'cell-edit': true,
      'row-add': true, 'row-delete': true, 'col-add': true, 'col-delete': true,
      'field-rename': false, 'manage-members': false, 'delete-doc': false,
    },
  },
  viewer: {
    name: 'viewer', label: '查看者', color: '#52c41a', description: '只读，仅可导出',
    permissions: {
      import: false, export: true, 'cell-edit': false,
      'row-add': false, 'row-delete': false, 'col-add': false, 'col-delete': false,
      'field-rename': false, 'manage-members': false, 'delete-doc': false,
    },
  },
};

let roleCache: Map<string, RoleInfo> | null = null;

export async function loadRoles(): Promise<Map<string, RoleInfo>> {
  if (roleCache) return roleCache;
  const prisma = getPrisma();
  const dbRoles = await prisma.role.findMany();
  const map = new Map<string, RoleInfo>();
  for (const key of Object.keys(SYSTEM_ROLE_DEFS)) {
    const def = SYSTEM_ROLE_DEFS[key];
    map.set(key, { ...def, isSystem: true });
  }
  for (const r of dbRoles) {
    let perms: Record<string, boolean> = {};
    try { perms = r.permissions ? JSON.parse(r.permissions) : {}; } catch {}
    map.set(r.name, {
      name: r.name, label: r.label || r.name, color: r.color,
      description: r.description, permissions: perms, isSystem: r.isSystem,
    });
  }
  roleCache = map;
  return map;
}

export function invalidateRoleCache() {
  roleCache = null;
}

export async function getRolePermissions(roleName: string): Promise<Record<string, boolean>> {
  const roles = await loadRoles();
  const role = roles.get(roleName);
  if (!role) return Object.fromEntries(Object.keys(PERMISSION_CATALOG).map(k => [k, false]));
  return role.permissions;
}

export async function getRoleInfo(roleName: string): Promise<RoleInfo | null> {
  const roles = await loadRoles();
  return roles.get(roleName) || null;
}

export async function getAllRoles(): Promise<RoleInfo[]> {
  const roles = await loadRoles();
  return Array.from(roles.values());
}

// Resolve user's role & permissions on an active (non-deleted) document
export async function resolveDocPermission(userId: string, documentId: string) {
  const prisma = getPrisma();
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: { ownerId: true, status: true },
  });
  if (!doc || doc.status !== 1) return { role: null, permissions: null };

  let roleName: string | null = null;
  if (doc.ownerId === userId) {
    roleName = 'admin';
  } else {
    const perm = await prisma.permission.findUnique({
      where: { userId_documentId: { userId, documentId } },
    });
    roleName = perm?.role || null;
  }
  if (!roleName) return { role: null, permissions: null };

  const perms = await getRolePermissions(roleName);
  return { role: roleName, permissions: perms };
}

// Active document visibility requires ownership or explicit permission
export async function isDocVisible(userId: string, documentId: string): Promise<boolean> {
  const prisma = getPrisma();
  const doc = await prisma.document.findUnique({
    where: { id: documentId },
    select: { ownerId: true, status: true },
  });
  if (!doc || doc.status !== 1) return false;
  if (doc.ownerId === userId) return true;
  const perm = await prisma.permission.findUnique({
    where: { userId_documentId: { userId, documentId } },
  });
  return !!perm;
}

export async function hasDocPermission(userId: string, documentId: string, key: string): Promise<boolean> {
  const { permissions } = await resolveDocPermission(userId, documentId);
  return !!permissions && permissions[key] === true;
}

// Global permission (used for document import): system manager/superadmin or union of active doc roles
export async function hasGlobalPermission(userId: string, key: string): Promise<boolean> {
  const prisma = getPrisma();
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { status: true, systemRole: true },
  });
  if (!user || user.status !== 1) return false;
  if (user.systemRole === 'superadmin' || user.systemRole === 'manager') return true;

  const perms = await prisma.permission.findMany({
    where: { userId, document: { status: 1 } },
    select: { role: true },
  });
  const roleNames = new Set(perms.map(p => p.role));
  for (const rn of roleNames) {
    const p = await getRolePermissions(rn);
    if (p[key] === true) return true;
  }
  return false;
}

export const PERMISSION_KEYS = Object.keys(PERMISSION_CATALOG);

export const OP_TO_PERMISSION: Record<string, string> = {
  'cell-update': 'cell-edit',
  'row-add': 'row-add',
  'row-delete': 'row-delete',
  'col-add': 'col-add',
  'col-delete': 'col-delete',
  'field-rename': 'field-rename',
  'col-lock': 'manage-members',
  'import': 'import',
  'export': 'export',
};
