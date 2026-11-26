import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { getPrisma } from './config/database';
import { SYSTEM_ROLE_DEFS } from './services/permissions';

export async function seed() {
  const prisma = getPrisma();

  // Always ensure built-in role definitions exist without altering custom roles
  for (const [name, def] of Object.entries(SYSTEM_ROLE_DEFS)) {
    await prisma.role.upsert({
      where: { name },
      update: {
        label: def.label,
        color: def.color,
        description: def.description,
        permissions: JSON.stringify(def.permissions),
        isSystem: true,
      },
      create: {
        name,
        label: def.label,
        color: def.color,
        description: def.description,
        permissions: JSON.stringify(def.permissions),
        isSystem: true,
      },
    });
  }

  // Never overwrite existing users, passwords, documents, or permissions on restart
  const existingUsers = await prisma.user.count();
  if (existingUsers > 0) {
    console.log('[SEED] Existing database records detected; preserving existing users, passwords, and documents.');
    return;
  }

  const isProd = process.env.NODE_ENV === 'production';
  const seedDemo = !isProd || process.env.SEED_DEMO_DATA === 'true';

  if (!seedDemo) {
    const envPass = process.env.INIT_ADMIN_PASSWORD || '';
    const useEnvPass = envPass.length >= 6 && envPass.length <= 64;
    const initialPassword = useEnvPass ? envPass : crypto.randomBytes(12).toString('base64url');
    const passwordHash = await bcrypt.hash(initialPassword, 10);

    await prisma.user.create({
      data: {
        id: 'user-admin',
        username: 'admin',
        email: 'admin@collabdocs.local',
        employeeId: 'A0001',
        department: '管理部',
        passwordHash,
        displayName: '系统管理员',
        systemRole: 'superadmin',
        mustChangePassword: !useEnvPass,
        status: 1,
      },
    });
    console.log('[SEED] Initial production superadmin account created: admin');
    if (!useEnvPass) {
      console.log(`[SEED] Generated one-time initial password for admin (change on first login): ${initialPassword}`);
    }
    return;
  }

  // Purely fictional demo data for non-production or explicit SEED_DEMO_DATA=true
  const demoHash = await bcrypt.hash('admin123', 10);
  const users = [
    {
      id: 'user-admin',
      username: 'admin',
      email: 'admin@collabdocs.local',
      employeeId: 'A0001',
      department: '管理部',
      passwordHash: demoHash,
      displayName: '系统管理员',
      systemRole: 'superadmin',
      mustChangePassword: false,
      status: 1,
    },
    {
      id: 'user-editor',
      username: 'editor',
      email: 'editor@collabdocs.local',
      employeeId: 'E0001',
      department: 'S1',
      passwordHash: demoHash,
      displayName: 'S1编辑员',
      systemRole: 'user',
      mustChangePassword: false,
      status: 1,
    },
    {
      id: 'user-viewer',
      username: 'viewer',
      email: 'viewer@collabdocs.local',
      employeeId: 'V0001',
      department: 'S2',
      passwordHash: demoHash,
      displayName: 'S2查看员',
      systemRole: 'user',
      mustChangePassword: false,
      status: 1,
    },
  ];

  for (const u of users) {
    await prisma.user.create({ data: u });
  }

  const docs = [
    {
      id: 'doc-demo-001',
      title: '示例文档-库存表',
      ownerId: users[0].id,
      docType: 'spreadsheet',
      status: 1,
      settings: JSON.stringify(generateDefaultData('示例文档-库存表')),
    },
    {
      id: 'doc-demo-002',
      title: '团队周报模板',
      ownerId: users[0].id,
      docType: 'spreadsheet',
      status: 1,
      settings: JSON.stringify(generateDefaultData('团队周报模板')),
    },
    {
      id: 'doc-demo-003',
      title: '示例：车间周期计划表',
      ownerId: users[0].id,
      docType: 'spreadsheet',
      status: 1,
      settings: JSON.stringify(generateFactoryPlanData()),
    },
  ];

  for (const d of docs) {
    const existing = await prisma.document.findUnique({ where: { id: d.id } });
    if (!existing) {
      await prisma.document.create({ data: d });
    }
  }

  const perms = [
    { documentId: docs[0].id, userId: users[0].id, role: 'admin' },
    { documentId: docs[0].id, userId: users[1].id, role: 'editor' },
    { documentId: docs[0].id, userId: users[2].id, role: 'viewer' },
    { documentId: docs[2].id, userId: users[0].id, role: 'admin' },
    { documentId: docs[2].id, userId: users[1].id, role: 'editor' },
    { documentId: docs[2].id, userId: users[2].id, role: 'viewer' },
  ];

  for (const p of perms) {
    const existing = await prisma.permission.findUnique({
      where: { userId_documentId: { userId: p.userId, documentId: p.documentId } },
    });
    if (!existing) {
      await prisma.permission.create({ data: p });
    }
  }

  console.log('[SEED] Demo accounts initialized: admin / editor / viewer (password: admin123)');
}

function generateDefaultData(title: string) {
  return {
    name: title,
    index: 0,
    order: 0,
    status: 1,
    columns: [
      { name: '任务名称', field: 'col_0', type: 'text', width: 150 },
      { name: '负责人', field: 'col_1', type: 'text', width: 100 },
      { name: '状态', field: 'col_2', type: 'text', width: 100 },
      { name: '截止日期', field: 'col_3', type: 'text', width: 120 },
      { name: '备注', field: 'col_4', type: 'text', width: 200 },
    ],
    rows: [
      { col_0: '需求分析', col_1: '示例成员A', col_2: '进行中', col_3: '2026-12-05', col_4: '' },
      { col_0: '界面原型', col_1: '示例成员B', col_2: '未开始', col_3: '2026-12-10', col_4: '' },
      { col_0: '前端联调', col_1: '示例成员C', col_2: '已完成', col_3: '2026-11-28', col_4: '' },
      { col_0: '接口测试', col_1: '示例成员D', col_2: '进行中', col_3: '2026-12-15', col_4: '' },
      { col_0: '上线检查', col_1: '示例成员E', col_2: '未开始', col_3: '2026-12-20', col_4: '' },
    ],
  };
}

// Fictional factory periodic plan table for row-level factory isolation and overdue/notification demo
function generateFactoryPlanData() {
  const now = Date.now();
  return {
    name: '示例：车间周期计划表',
    index: 0,
    order: 0,
    status: 1,
    columns: [
      { name: '厂别', field: 'f', type: 'text', width: 80 },
      { name: '任务内容', field: 't', type: 'text', width: 260 },
      { name: '负责人', field: 'o', type: 'text', width: 100 },
      { name: '推送周期', field: 'p', type: 'text', width: 90 },
    ],
    rows: [
      { f: 'S1', t: '晨会安全宣讲与设备点检', o: '示例员A', p: '1d' },
      { f: 'S1', t: '生产线巡检记录', o: '示例员B', p: '1d' },
      { f: 'S2', t: '物料盘点上报表', o: '示例员C', p: '1w' },
      { f: 'W2', t: '消防通道检查', o: '示例员D', p: '1w' },
      { f: 'W8', t: '月度设备保养', o: '示例员E', p: '1m' },
    ],
    logs: [
      {
        time: new Date(now - 2 * 86400000).toISOString(),
        user: '系统管理员',
        action: 'cell-update',
        details: { row: 1, column: 2, columnName: '任务内容', oldValue: '晨会', newValue: '晨会安全宣讲与设备点检' },
      },
      {
        time: new Date(now - 1 * 86400000).toISOString(),
        user: '系统管理员',
        action: 'cell-update',
        details: { row: 3, column: 2, columnName: '任务内容', oldValue: '物料盘点', newValue: '物料盘点上报表' },
      },
    ],
    lockedCols: [],
  };
}
