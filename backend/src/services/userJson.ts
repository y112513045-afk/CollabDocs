// 人员信息本地 JSON 文件持久化服务
import fs from 'fs';
import path from 'path';
import { getPrisma } from '../config/database';

const DATA_DIR = path.resolve(__dirname, '../../data');
const USERS_JSON_PATH = path.join(DATA_DIR, 'users.json');

export function getUsersJsonPath() {
  return USERS_JSON_PATH;
}

// 将当前全部人员写入本地 JSON 文件（原子写入）
export async function exportUsersToJson(): Promise<number> {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const users = await getPrisma().user.findMany({
      where: { status: 1 },
      select: {
        id: true, username: true, email: true, employeeId: true,
        department: true, displayName: true, status: true, createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
    const payload = {
      exportedAt: new Date().toISOString(),
      total: users.length,
      users: users.map(u => ({
        name: u.displayName || u.username,
        employeeId: u.employeeId || '',
        department: u.department || '',
        account: u.username,
        email: u.email,
        createdAt: u.createdAt,
      })),
    };
    const tmp = USERS_JSON_PATH + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
    fs.renameSync(tmp, USERS_JSON_PATH);
    return payload.total;
  } catch (e) {
    console.error('[USERS_JSON] 导出失败:', e);
    return 0;
  }
}
