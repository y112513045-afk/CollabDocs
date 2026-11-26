import type { Server } from 'socket.io';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../config/database';
import { FACTORIES } from '../config/factories';
import {
  getNotifications, saveNotifications, touchRowTrack, savePushTrack, getPushTrack,
  TaskNotification, PushUnit,
} from './taskStore';

export interface ParsedPeriod {
  interval: number;
  unit: PushUnit;
}

export const UNIT_TEXT: Record<PushUnit, string> = { d: '天', w: '周', m: '月' };

export function parsePeriod(v: any): ParsedPeriod | null {
  const m = /^\s*(\d{1,3})\s*([dwm])\s*$/i.exec(String(v ?? '').trim());
  if (!m) return null;
  const interval = parseInt(m[1], 10);
  if (!Number.isFinite(interval) || interval < 1 || interval > 365) return null;
  return { interval, unit: m[2].toLowerCase() as PushUnit };
}

export function isFactoryColumn(columns: any, rows: any): boolean {
  const col0 = (columns || [])[0];
  if (!col0 || !col0.field) return false;
  if (/厂别|工厂|厂区|部门/.test(String(col0.name || ''))) return true;
  const vals = (rows || [])
    .filter((r: any) => r && typeof r === 'object')
    .map((r: any) => String(r[col0.field] ?? '').trim())
    .filter(Boolean);
  if (!vals.length) return false;
  const hit = vals.filter((v: string) => /^[SW]\d+$/i.test(v) || FACTORIES.includes(v as any));
  return hit.length / vals.length >= 0.5;
}

export function isPeriodColumn(columns: any, rows: any): boolean {
  const cols = columns || [];
  if (!cols.length) return false;
  const last = cols[cols.length - 1];
  if (!last || !last.field) return false;
  if (/周期|频率|频次/.test(String(last.name || ''))) return true;
  const vals = (rows || [])
    .filter((r: any) => r && typeof r === 'object')
    .map((r: any) => String(r[last.field] ?? '').trim())
    .filter(Boolean);
  if (!vals.length) return false;
  const hit = vals.filter((v: string) => /^\d{1,3}\s*[dwm]$/i.test(v));
  return hit.length / vals.length >= 0.5;
}

// Single-pass index of latest cell-update log timestamps per 0-based row index
export function buildRowLastModMap(data: any): Map<number, number> {
  const map = new Map<number, number>();
  const logs = (data && Array.isArray(data.logs) ? data.logs : []) as any[];
  for (const l of logs) {
    if (l && l.action === 'cell-update' && l.details && typeof l.details.row === 'number') {
      const ri = l.details.row - 1;
      if (ri < 0) continue;
      const t = l.time ? new Date(l.time).getTime() : 0;
      if (Number.isFinite(t)) {
        const prev = map.get(ri);
        if (prev === undefined || t > prev) map.set(ri, t);
      }
    }
  }
  return map;
}

export function addInterval(base: Date, interval: number, unit: PushUnit): Date {
  const d = new Date(base.getTime());
  if (unit === 'd') d.setDate(d.getDate() + interval);
  else if (unit === 'w') d.setDate(d.getDate() + interval * 7);
  else {
    const day = d.getDate();
    d.setMonth(d.getMonth() + interval);
    if (d.getDate() !== day) d.setDate(0);
  }
  return d;
}

function rowAnchorMs(data: any, docId: string, ri: number, lastModMap?: Map<number, number>): number {
  const map = lastModMap || buildRowLastModMap(data);
  const modified = map.get(ri);
  if (modified !== undefined) return modified;
  const track = touchRowTrack(docId, ri);
  return track.firstSeen;
}

function dailyFireAt(anchor: Date, period: ParsedPeriod, k: number): Date {
  const day = new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate());
  const occ = addInterval(day, k * period.interval, 'd');
  occ.setHours(8, 30, 0, 0);
  return occ;
}

function nextSundayMidnight(from: Date): Date {
  const base = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 0, 0, 0, 0);
  const daysToMonday = (1 - base.getDay() + 7) % 7;
  let cand = new Date(base.getFullYear(), base.getMonth(), base.getDate() + daysToMonday, 0, 0, 0, 0);
  if (cand.getTime() <= from.getTime()) {
    cand = new Date(cand.getFullYear(), cand.getMonth(), cand.getDate() + 7, 0, 0, 0, 0);
  }
  return cand;
}

function weeklyFireAt(createdAt: Date, interval: number, idx: number): Date {
  const anchor = nextSundayMidnight(createdAt);
  return new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + idx * interval * 7, 0, 0, 0, 0);
}

function monthlyFireAt(createdAt: Date, interval: number, idx: number): Date {
  const y = createdAt.getFullYear();
  const m = createdAt.getMonth();
  return new Date(y, m + 1 + idx * interval, 1, 0, 0, 0, 0);
}

export function isRowRed(anchorMs: number, period: ParsedPeriod, now: Date): boolean {
  const deadline = addInterval(new Date(anchorMs), period.interval, period.unit);
  return now.getTime() >= deadline.getTime();
}

function nextFireAt(createdAt: Date, period: ParsedPeriod, anchorMs: number, lastFired: number): Date {
  if (period.unit === 'w') {
    const a0 = weeklyFireAt(createdAt, period.interval, 0);
    if (a0.getTime() > lastFired) return a0;
    const step = period.interval * 7 * 86400000;
    let idx = Math.max(1, Math.floor((lastFired - a0.getTime()) / step));
    let fire = weeklyFireAt(createdAt, period.interval, idx);
    while (fire.getTime() <= lastFired) { idx++; fire = weeklyFireAt(createdAt, period.interval, idx); if (idx > 10000) break; }
    return fire;
  }
  if (period.unit === 'm') {
    const a0 = monthlyFireAt(createdAt, period.interval, 0);
    if (a0.getTime() > lastFired) return a0;
    let idx = Math.max(1, Math.floor((lastFired - a0.getTime()) / (period.interval * 30 * 86400000)));
    let fire = monthlyFireAt(createdAt, period.interval, idx);
    while (fire.getTime() <= lastFired) { idx++; fire = monthlyFireAt(createdAt, period.interval, idx); if (idx > 1200) break; }
    return fire;
  }
  const anchor = new Date(anchorMs);
  let k = 0;
  let occ = dailyFireAt(anchor, period, 0);
  while (occ.getTime() <= lastFired || occ.getTime() < anchorMs) {
    k++;
    occ = dailyFireAt(anchor, period, k);
    if (k > 10000) break;
  }
  return occ;
}

function buildRowContent(docTitle: string, ri: number, row: any, columns: any, factory: string, periodText: string): string {
  const lines: string[] = [];
  for (const c of columns) {
    if (!c || !c.field) continue;
    const v = row[c.field];
    if (v != null && String(v).trim() !== '') lines.push((c.name || c.field) + ': ' + String(v));
  }
  const head = `【${periodText}周期提醒】《${docTitle}》第 ${ri + 1} 行（厂别 ${factory}）`;
  return head + '\n' + (lines.join('\n') || '（该行暂无内容）');
}

export interface RowPushStatus {
  ri: number;
  factory: string;
  period: string;
  periodText: string;
  nextFireAt: number | null;
  isRed: boolean;
  baseTime: number | null;
}

export function rowPushStatus(
  docData: any,
  docId: string,
  ri: number,
  createdAt: Date | string | null,
  lastModMap?: Map<number, number>
): RowPushStatus | null {
  const columns = (docData && Array.isArray(docData.columns) ? docData.columns : []) as any[];
  const rows = (docData && Array.isArray(docData.rows) ? docData.rows : []) as any[];
  const row = rows[ri];
  if (!row || typeof row !== 'object' || !columns.length || !columns[0]?.field || !columns[columns.length - 1]?.field) return null;
  const factory = String(row[columns[0].field] ?? '').trim();
  const periodRaw = String(row[columns[columns.length - 1].field] ?? '').trim();
  const period = parsePeriod(periodRaw);
  if (!period || !factory) return null;
  const anchorMs = rowAnchorMs(docData, docId, ri, lastModMap);
  const now = new Date();
  const track = touchRowTrack(docId, ri);
  const created = createdAt ? new Date(createdAt) : new Date();
  const next = nextFireAt(created, period, anchorMs, track.lastFired);
  return {
    ri,
    factory,
    period: periodRaw,
    periodText: `${period.interval}${period.unit}`,
    nextFireAt: next.getTime(),
    isRed: isRowRed(anchorMs, period, now),
    baseTime: anchorMs,
  };
}

// Deliver a row reminder ONLY if the document is still active and ONLY to users with explicit document visibility
export async function pushRow(io: Server, docData: any, docId: string, docTitle: string, ri: number): Promise<boolean> {
  const columns = (docData && Array.isArray(docData.columns) ? docData.columns : []) as any[];
  const rows = (docData && Array.isArray(docData.rows) ? docData.rows : []) as any[];
  const row = rows[ri];
  if (!row || typeof row !== 'object' || !columns.length) return false;
  const factory = String(row[columns[0].field] ?? '').trim();
  const periodRaw = String(row[columns[columns.length - 1].field] ?? '').trim();
  const period = parsePeriod(periodRaw);
  if (!period || !factory) return false;

  const prisma = getPrisma();
  // Re-verify active status and explicit document membership right before dispatch (cancels in-flight pushes on delete)
  const freshDoc = await prisma.document.findUnique({
    where: { id: docId },
    select: { status: true, ownerId: true, permissions: { select: { userId: true } } },
  });
  if (!freshDoc || freshDoc.status !== 1) return false;

  const allowedUserIds = Array.from(new Set([freshDoc.ownerId, ...freshDoc.permissions.map(p => p.userId)]));
  if (!allowedUserIds.length) return true;

  const users = await prisma.user.findMany({
    where: { department: factory, status: 1, id: { in: allowedUserIds } },
  });
  if (!users.length) return true;

  const content = buildRowContent(docTitle, ri, row, columns, factory, `${period.interval}${period.unit}`);
  const now = Date.now();
  const notifs = getNotifications();
  for (const u of users) {
    const notif: TaskNotification = {
      id: uuidv4(),
      targetUserId: u.id,
      employeeId: u.employeeId || '',
      taskId: docId + ':' + ri,
      documentId: docId,
      documentTitle: docTitle,
      row: ri,
      factory,
      periodText: `${period.interval}${period.unit}`,
      content,
      createdAt: now,
      read: false,
    };
    notifs.push(notif);
    io.to('user:' + u.id).emit('task:notification', {
      id: notif.id, taskId: notif.taskId, documentId: notif.documentId,
      documentTitle: notif.documentTitle, row: notif.row, factory: notif.factory,
      periodText: notif.periodText, content: notif.content, createdAt: notif.createdAt,
    });
  }
  if (notifs.length > 500) notifs.splice(0, notifs.length - 500);
  saveNotifications(notifs);
  return true;
}

const TICK_MS = 30 * 1000;
let timer: NodeJS.Timeout | null = null;
let running = false;

export async function runSchedulerTick(io: Server) {
  if (running) return;
  running = true;
  try {
    const prisma = getPrisma();
    const docs = await prisma.document.findMany({ where: { status: 1, docType: 'spreadsheet' } });
    const now = new Date();
    for (const doc of docs) {
      // Isolate per-document errors so one malformed record cannot abort later documents
      try {
        let data: any = null;
        try { data = doc.settings ? JSON.parse(doc.settings) : null; } catch { data = null; }
        if (!data || !Array.isArray(data.columns) || !Array.isArray(data.rows)) continue;
        if (!isPeriodColumn(data.columns, data.rows)) continue;
        const col0 = data.columns[0];
        const lastCol = data.columns[data.columns.length - 1];
        if (!col0?.field || !lastCol?.field) continue;

        const lastModMap = buildRowLastModMap(data);
        for (let ri = 0; ri < data.rows.length; ri++) {
          const row = data.rows[ri];
          if (!row || typeof row !== 'object') continue;
          const factory = String(row[col0.field] ?? '').trim();
          const periodRaw = String(row[lastCol.field] ?? '').trim();
          const period = parsePeriod(periodRaw);
          if (!period || !factory) continue;

          const track = touchRowTrack(doc.id, ri);
          const anchorMs = rowAnchorMs(data, doc.id, ri, lastModMap);
          const next = nextFireAt(doc.createdAt, period, anchorMs, track.lastFired);
          if (now.getTime() >= next.getTime()) {
            const delivered = await pushRow(io, data, doc.id, doc.title, ri);
            if (!delivered) break; // Document soft-deleted mid-tick
            track.lastFired = now.getTime();
          }
        }
        savePushTrack(getPushTrack());
      } catch (docErr) {
        console.error('[TASK] Document tick error:', doc.id, docErr);
      }
    }
  } catch (e) {
    console.error('[TASK] Scheduler tick error:', e);
  } finally {
    running = false;
  }
}

export function initTaskScheduler(io: Server) {
  if (timer) return;
  timer = setInterval(() => { runSchedulerTick(io).catch(e => console.error('[TASK] tick error:', e)); }, TICK_MS);
  runSchedulerTick(io).catch(e => console.error('[TASK] initial tick error:', e));
  console.log('[TASK] Periodic task scheduler started (30s interval)');
}
