import fs from 'fs';
import path from 'path';

export type PushUnit = 'd' | 'w' | 'm';

// 推送通知记录（按账户隔离：targetUserId 为空表示未找到接收人）
export interface TaskNotification {
  id: string;
  targetUserId: string | null;
  employeeId: string;
  taskId: string;
  documentId: string;
  documentTitle: string;
  row: number;
  factory: string;
  periodText: string;
  content: string;
  createdAt: number;
  read: boolean;
}

// 自动周期推送的行级跟踪：firstSeen（无修改记录时作为周期起点）、lastFired（去重，防止重复推送）
export interface RowPushTrack {
  firstSeen: number;
  lastFired: number;
}

const DATA_DIR = path.resolve(__dirname, '../../data');
const NOTIFS_FILE = path.join(DATA_DIR, 'task-notifications.json');
const TRACK_FILE = path.join(DATA_DIR, 'push-track.json');

let notifsCache: TaskNotification[] | null = null;
let trackCache: Record<string, Record<string, RowPushTrack>> | null = null;

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson<T>(file: string, fallback: T): T {
  try {
    ensureDir();
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.warn('[TASK] 读取 ' + file + ' 失败:', e);
    return fallback;
  }
}

function writeJson(file: string, data: any) {
  ensureDir();
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

// ===== 通知 =====
export function getNotifications(): TaskNotification[] {
  if (!notifsCache) notifsCache = readJson<TaskNotification[]>(NOTIFS_FILE, []);
  return notifsCache;
}

export function saveNotifications(list: TaskNotification[]) {
  notifsCache = list;
  writeJson(NOTIFS_FILE, list);
}

// ===== 行级推送跟踪 =====
export function getPushTrack(): Record<string, Record<string, RowPushTrack>> {
  if (!trackCache) trackCache = readJson(TRACK_FILE, {});
  return trackCache;
}

export function savePushTrack(track: Record<string, Record<string, RowPushTrack>>) {
  trackCache = track;
  writeJson(TRACK_FILE, track);
}

export function getRowTrack(docId: string, ri: number): RowPushTrack | null {
  const track = getPushTrack();
  const doc = track[docId];
  return doc && doc[ri] ? doc[ri] : null;
}

export function touchRowTrack(docId: string, ri: number): RowPushTrack {
  const track = getPushTrack();
  if (!track[docId]) track[docId] = {};
  if (!track[docId][ri]) track[docId][ri] = { firstSeen: Date.now(), lastFired: 0 };
  return track[docId][ri];
}
