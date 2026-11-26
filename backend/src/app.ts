import express from 'express';
import { createServer } from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import dotenv from 'dotenv';
import path from 'path';
import { authRoutes } from './routes/auth.routes';
import { documentRoutes, permissionRouter } from './routes/document.routes';
import { roleRoutes } from './routes/role.routes';
import { userRoutes } from './routes/user.routes';
import { taskRoutes } from './routes/task.routes';
import { setupSocketHandlers } from './socket/document.handler';
import { initTaskScheduler } from './services/taskScheduler';
import { errorHandler } from './middleware/errorHandler';
import { globalRateLimit, loginRateLimit } from './middleware/rateLimit';
import { seed } from './seed';

dotenv.config();

const app = express();
const httpServer = createServer(app);

// CORS 白名单
// 未配置 CORS_ORIGIN 时默认允许所有来源（内网/局域网部署场景），
// 生产环境建议在 .env 中设置 CORS_ORIGIN 为具体域名白名单
const rawOrigins = process.env.CORS_ORIGIN;
const allowedOrigins = rawOrigins
  ? rawOrigins.split(',').map(s => s.trim()).filter(Boolean)
  : true; // true = 反射请求来源（允许局域网 IP 直接访问）

const corsOptions: any = {
  origin: allowedOrigins,
  credentials: true,
};

// Socket.IO
const io = new Server(httpServer, {
  cors: corsOptions,
  pingTimeout: 60000,
  pingInterval: 25000,
});
app.set('io', io);

// 安全中间件
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'", 'https://cdn.sheetjs.com'],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      connectSrc: ["'self'", 'ws:', 'wss:', 'http:', 'https:'],
      imgSrc: ["'self'", 'data:'],
      fontSrc: ["'self'"],
      // 局域网 http 访问需要关闭，否则浏览器会把 http 请求强制升级为 https 导致失败
      upgradeInsecureRequests: null,
    },
  },
  xFrameOptions: { action: 'deny' },
  // HSTS 关闭：局域网内使用 http 访问，开启后浏览器会强制跳 https 导致连不上
  hsts: false,
}));
app.disable('x-powered-by');
app.use(cors(corsOptions));
app.use(morgan('dev'));
app.use(globalRateLimit);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// 静态托管前端
const demoDir = path.resolve(__dirname, '../../demo');
app.use(express.static(demoDir));
app.get('/', (_req, res) => res.sendFile(path.join(demoDir, 'collab-docs-demo.html')));

// API
app.use('/api/auth', loginRateLimit, authRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/documents/:id/members', permissionRouter);
app.use('/api/roles', roleRoutes);
app.use('/api/users', userRoutes);
app.use('/api/tasks', taskRoutes);

app.get('/health', (_req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));
app.use(errorHandler);

// Socket.IO, scheduler, seed, and HTTP listen
const PORT = process.env.PORT || 3000;
async function bootstrap() {
  try {
    await seed();
  } catch (e: any) {
    console.warn('Seed initialization:', e.message || 'already initialized');
  }
  setupSocketHandlers(io);
  initTaskScheduler(io);
  httpServer.listen(PORT, () => {
    console.log(`========================================`);
    console.log(`  CollabDocs V5 (Prisma + SQLite)`);
    console.log(`  地址: http://localhost:${PORT}`);
    console.log(`========================================`);
  });
}

bootstrap();

export { io, app };
