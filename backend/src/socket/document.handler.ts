import { Server, Socket } from 'socket.io';
import { authenticateToken } from '../routes/auth.routes';
import { isDocVisible, resolveDocPermission } from '../services/permissions';
import { isFactoryColumn } from '../services/taskScheduler';
import { isValidFactory } from '../config/factories';
import { getPrisma } from '../config/database';

interface OnlineUser {
  userId: string;
  userName: string;
  color: string;
  cursorPos?: { row: number; col: number };
  selection?: { row: number[]; column: number[] };
}

const documentRooms = new Map<string, Map<string, OnlineUser>>();

const COLORS = [
  '#e74c3c', '#3498db', '#2ecc71', '#f39c12', '#9b59b6',
  '#1abc9c', '#e67e22', '#34495e', '#16a085', '#c0392b',
];

const SOCKET_OP_TO_PERM: Record<string, string> = {
  cellUpdate: 'cell-edit',
  fullSync: 'cell-edit',
  clear: 'cell-edit',
  rowAdd: 'row-add',
  rowDel: 'row-delete',
  colAdd: 'col-add',
  colDel: 'col-delete',
  fieldRename: 'field-rename',
  import: 'import',
};

function getUserColor(): string {
  return COLORS[Math.floor(Math.random() * COLORS.length)];
}

function leaveDocumentRoom(socket: Socket, documentId: string) {
  const room = documentRooms.get(documentId);
  if (!room || !room.has(socket.id)) return;
  const user = room.get(socket.id)!;
  room.delete(socket.id);
  socket.to(`doc:${documentId}`).emit('user:left', {
    userId: user.userId,
    userName: user.userName,
    onlineCount: room.size,
  });
  if (room.size === 0) documentRooms.delete(documentId);
}

function evictSocketFromDoc(socket: Socket, documentId: string) {
  leaveDocumentRoom(socket, documentId);
  socket.leave(`doc:${documentId}`);
  if (socket.data.documentId === documentId) socket.data.documentId = null;
}

function leaveAllUserRooms(socket: Socket) {
  for (const r of socket.rooms) {
    if (r.startsWith('user:')) socket.leave(r);
  }
}

async function verifyLiveSocketAuth(token?: any) {
  if (!token || typeof token !== 'string') return null;
  try {
    return await authenticateToken(token);
  } catch {
    return null;
  }
}

export function setupSocketHandlers(io: Server) {
  io.on('connection', (socket: Socket) => {
    // Join document collaboration room (requires valid live user + active document visibility)
    socket.on('join:document', async (data: { documentId: string; user?: { id?: string; name?: string }; token?: string }) => {
      try {
        if (!data || typeof data.documentId !== 'string' || !data.documentId || data.documentId.length > 64) return;
        const documentId = data.documentId;
        const token = (data as any).token;
        const user = await verifyLiveSocketAuth(token);
        if (!user) return;

        const visible = await isDocVisible(user.id, documentId);
        if (!visible) return;

        // Clean up any previously joined document room before joining the new one
        if (socket.data.documentId && socket.data.documentId !== documentId) {
          evictSocketFromDoc(socket, socket.data.documentId);
        }
        for (const [existingDocId, existingRoom] of documentRooms.entries()) {
          if (existingDocId !== documentId && existingRoom.has(socket.id)) {
            evictSocketFromDoc(socket, existingDocId);
          }
        }

        const userName = (user.displayName || user.username || '协作者').trim().slice(0, 30);

        socket.join(`doc:${documentId}`);
        socket.data.documentId = documentId;
        socket.data.userId = user.id;
        socket.data.docToken = token;

        if (!documentRooms.has(documentId)) {
          documentRooms.set(documentId, new Map());
        }
        const room = documentRooms.get(documentId)!;
        const onlineUser: OnlineUser = {
          userId: user.id,
          userName,
          color: getUserColor(),
        };
        room.set(socket.id, onlineUser);

        socket.to(`doc:${documentId}`).emit('user:joined', {
          user: onlineUser,
          onlineCount: room.size,
        });

        const onlineUsers = Array.from(room.values());
        socket.emit('presence:list', {
          users: onlineUsers.filter(u => u.userId !== user.id),
          onlineCount: room.size,
        });
      } catch (err) {
        console.error('[SOCKET] join:document error:', err);
      }
    });

    // Leave document room
    socket.on('leave:document', (data?: { documentId?: string }) => {
      const documentId = (data && typeof data.documentId === 'string' && data.documentId) || socket.data.documentId;
      if (!documentId) return;
      evictSocketFromDoc(socket, documentId);
    });

    // Join personal notification room (leaves any prior user:* rooms on account switch)
    socket.on('user:join', async (data: { userId?: string; token?: string }) => {
      try {
        leaveAllUserRooms(socket);
        const user = await verifyLiveSocketAuth(data && data.token);
        if (!user) return;
        socket.data.userId = user.id;
        socket.data.userToken = data?.token;
        socket.join('user:' + user.id);
      } catch (err) {
        console.error('[SOCKET] user:join error:', err);
      }
    });

    // Leave personal notification room on logout / switch
    socket.on('user:leave', () => {
      leaveAllUserRooms(socket);
      socket.data.userToken = null;
    });

    // Document update relay with live sender/recipient authorization & factory filtering
    socket.on('document:update', async (data: { documentId: string; update: any; userId?: string }) => {
      try {
        if (!data || typeof data !== 'object' || typeof data.documentId !== 'string') return;
        const documentId = data.documentId;
        if (socket.data.documentId !== documentId) return;
        const room = documentRooms.get(documentId);
        if (!room || !room.has(socket.id)) return;

        // Re-verify sender token & active document permission on every event
        const sender = await verifyLiveSocketAuth(socket.data.docToken);
        if (!sender) {
          evictSocketFromDoc(socket, documentId);
          return;
        }
        const senderResolved = await resolveDocPermission(sender.id, documentId);
        if (!senderResolved.role || !senderResolved.permissions) {
          evictSocketFromDoc(socket, documentId);
          return;
        }

        const op = data.update;
        if (!op || typeof op !== 'object' || Array.isArray(op)) return;
        const requiredPerm = SOCKET_OP_TO_PERM[op.type];
        if (!requiredPerm || senderResolved.permissions[requiredPerm] !== true) return;

        const isInt = (v: any) => Number.isInteger(v) && v >= 0 && v < 100000;
        const isCellKey = (k: any) => typeof k === 'string' && /^[A-Z]{1,3}\d{1,7}$/.test(k);
        const text = (v: any, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
        let sanitized: any = null;

        switch (op.type) {
          case 'cellUpdate': {
            if (op.value !== null && op.value !== undefined && typeof op.value === 'object') return;
            const value = op.value == null ? '' : String(op.value);
            if (value.length > 10000) return;
            if (isInt(op.row) && isInt(op.col) && typeof op.field === 'string' && op.field) {
              sanitized = { type: 'cellUpdate', row: op.row, col: op.col, field: text(op.field, 64), value };
            } else if (isCellKey(op.key)) {
              sanitized = { type: 'cellUpdate', key: op.key, value };
            } else {
              return;
            }
            break;
          }
          case 'rowAdd': {
            if (!isInt(op.at)) return;
            sanitized = { type: 'rowAdd', at: op.at };
            break;
          }
          case 'rowDel': {
            if (!isInt(op.ri)) return;
            sanitized = { type: 'rowDel', ri: op.ri };
            break;
          }
          case 'colAdd': {
            if (!isInt(op.ci) || typeof op.field !== 'string' || !op.field) return;
            sanitized = { type: 'colAdd', ci: op.ci, field: text(op.field, 64), name: text(op.name, 100) || '新字段' };
            break;
          }
          case 'colDel': {
            if (typeof op.field !== 'string' || !op.field) return;
            sanitized = { type: 'colDel', field: text(op.field, 64) };
            break;
          }
          case 'fieldRename': {
            if (!isInt(op.ci) || typeof op.name !== 'string') return;
            sanitized = { type: 'fieldRename', ci: op.ci, name: text(op.name, 100) };
            break;
          }
          case 'fullSync': {
            // Only signal receivers to reload their own factory-filtered state from HTTP
            sanitized = { type: 'fullSync' };
            break;
          }
          case 'clear': {
            if (!Array.isArray(op.keys) || op.keys.length > 20000 || !op.keys.every(isCellKey)) return;
            sanitized = { type: 'clear', keys: op.keys };
            break;
          }
          case 'import': {
            if (typeof op.docId !== 'string' || !op.docId || op.docId.length > 64) return;
            sanitized = { type: 'import', docId: op.docId, fileName: text(op.fileName, 200) };
            break;
          }
          default:
            return;
        }

        // Load document factory structure to enforce row-level factory isolation on socket relay
        const docRecord = await getPrisma().document.findUnique({
          where: { id: documentId },
          select: { status: true, settings: true },
        });
        if (!docRecord || docRecord.status !== 1) {
          evictSocketFromDoc(socket, documentId);
          return;
        }
        let docData: any = null;
        try { docData = docRecord.settings ? JSON.parse(docRecord.settings) : null; } catch {}
        const columns = docData && Array.isArray(docData.columns) ? docData.columns : [];
        const rows = docData && Array.isArray(docData.rows) ? docData.rows : [];
        const factoryCol = isFactoryColumn(columns, rows);
        const f0 = factoryCol ? columns[0].field : null;

        let rowFactory: string | null = null;
        if (factoryCol && sanitized.type === 'cellUpdate' && typeof sanitized.row === 'number') {
          const senderIsSuper = sender.systemRole === 'superadmin' || senderResolved.role === 'admin';
          const targetRow = rows[sanitized.row];
          rowFactory = targetRow ? String(targetRow[f0] ?? '').trim() : '';
          if (!senderIsSuper) {
            const senderFactory = isValidFactory(sender.department) ? String(sender.department).trim() : '';
            if (!senderFactory || sanitized.col === 0 || rowFactory !== senderFactory) return;
          }
        }

        const outbound = {
          documentId,
          update: sanitized,
          userId: sender.id,
          timestamp: Date.now(),
        };

        for (const sid of Array.from(room.keys())) {
          if (sid === socket.id) continue;
          const peer = io.sockets.sockets.get(sid);
          if (!peer) {
            room.delete(sid);
            continue;
          }
          const peerUser = await verifyLiveSocketAuth(peer.data.docToken);
          if (!peerUser) {
            evictSocketFromDoc(peer, documentId);
            continue;
          }
          const peerResolved = await resolveDocPermission(peerUser.id, documentId);
          if (!peerResolved.role) {
            evictSocketFromDoc(peer, documentId);
            continue;
          }
          if (factoryCol && sanitized.type === 'cellUpdate') {
            const peerIsSuper = peerUser.systemRole === 'superadmin' || peerResolved.role === 'admin';
            if (!peerIsSuper) {
              const peerFactory = isValidFactory(peerUser.department) ? String(peerUser.department).trim() : '';
              if (!peerFactory || rowFactory === null || peerFactory !== rowFactory) {
                continue;
              }
            }
          }
          peer.emit('document:update', outbound);
        }
      } catch (err) {
        console.error('[SOCKET] document:update error:', err);
      }
    });

    // Cursor move (null-safe payload & room membership guard)
    socket.on('cursor:move', (data: { documentId: string; position: { row: number; col: number } }) => {
      if (!data || typeof data !== 'object' || typeof data.documentId !== 'string') return;
      if (socket.data.documentId !== data.documentId) return;
      const room = documentRooms.get(data.documentId);
      if (room && room.has(socket.id)) {
        const user = room.get(socket.id)!;
        user.cursorPos = data.position;
        socket.to(`doc:${data.documentId}`).emit('cursor:move', {
          userId: user.userId,
          userName: user.userName,
          color: user.color,
          position: data.position,
        });
      }
    });

    // Selection change (null-safe payload & room membership guard)
    socket.on('selection:change', (data: { documentId: string; selection: { row: number[]; column: number[] } }) => {
      if (!data || typeof data !== 'object' || typeof data.documentId !== 'string') return;
      if (socket.data.documentId !== data.documentId) return;
      const room = documentRooms.get(data.documentId);
      if (room && room.has(socket.id)) {
        const user = room.get(socket.id)!;
        user.selection = data.selection;
        socket.to(`doc:${data.documentId}`).emit('selection:change', {
          userId: user.userId,
          userName: user.userName,
          color: user.color,
          selection: data.selection,
        });
      }
    });

    // Clean up all joined document rooms on disconnect
    socket.on('disconnect', () => {
      for (const [docId, room] of Array.from(documentRooms.entries())) {
        if (room.has(socket.id)) {
          leaveDocumentRoom(socket, docId);
        }
      }
    });

    socket.on('ping', () => {
      socket.emit('pong', { timestamp: Date.now() });
    });
  });

  (io as any).getOnlineCount = (documentId: string): number => {
    const room = documentRooms.get(documentId);
    return room ? room.size : 0;
  };
}
