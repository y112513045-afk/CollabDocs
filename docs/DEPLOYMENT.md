# CollabDocs 部署手册

## 1. 环境准备

| 项目 | 要求 |
| --- | --- |
| 操作系统 | Windows / Linux（推荐 Ubuntu 22.04+） |
| Node.js | 20 LTS（唯一运行依赖） |
| 端口 | 3000（直连）或 80/443（经 Nginx） |
| 可选 | Docker + Docker Compose（容器化部署） |
| 可选 | Nginx + TLS 证书（HTTPS） |

无需安装 MySQL、Redis 等外部服务，当前版本使用 SQLite。

## 2. 获取代码并安装

```bash
# 1. 获取代码
git clone <仓库地址> CollabDocs
cd CollabDocs/backend

# 2. 安装依赖（自动生成 Prisma Client）
npm install

# 3. 初始化本地 SQLite 数据库表结构
npm run db:push

# 4. 编译 TypeScript
npm run build
```

> 若依赖安装后 Prisma 客户端未生成，执行 `npx prisma generate`。仓库默认不包含预置数据库文件，首次初始化请务必执行 `npm run db:push`。

## 3. 配置环境变量

```bash
cp .env.example .env
```

编辑 `backend/.env`：

| 变量 | 说明 | 生产建议 |
| --- | --- | --- |
| `PORT` | 服务端口 | `3000` |
| `NODE_ENV` | 运行环境 | `production` |
| `CORS_ORIGIN` | 允许的前端来源，逗号分隔 | 只填真实域名/IP |
| `DATABASE_URL` | SQLite 路径 | `file:./dev.db` |
| `JWT_SECRET` | JWT 密钥 | ≥32 位随机串（见下） |
| `JWT_EXPIRES_IN` | Token 有效期 | `24h`（可按安全要求缩短） |

生成强密钥：

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

生产模式下若 `JWT_SECRET` 缺失、过短或仍是模板值，服务会直接启动失败（这是有意设计）。

## 4. 首次启动

```bash
node dist/app.js      # 或 npm start
```

- 首次启动（非生产模式或显式设置 `SEED_DEMO_DATA=true`）自动写入虚构演示账号（`admin` / `editor` / `viewer`，密码 `admin123`）与示例文档；已有数据时重启不会覆写任何用户或文档
- 生产环境（`NODE_ENV=production` 且未开启 `SEED_DEMO_DATA=true`）首次空库仅创建 `admin`（可通过 `INIT_ADMIN_PASSWORD` 指定，否则自动生成一次性随机密码并打印在启动日志中），首次登录后系统会提示修改密码

### 常驻运行

使用 pm2（Windows / Linux 通用）：

```bash
npm i -g pm2
cd backend
pm2 start dist/app.js --name collabdocs
pm2 save
pm2 startup      # 按提示执行，实现开机自启
```

或使用 systemd（Linux）：

```ini
[Unit]
Description=CollabDocs
After=network.target

[Service]
WorkingDirectory=/opt/CollabDocs/backend
ExecStart=/usr/bin/node dist/app.js
Restart=always
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

## 5. Docker 部署

项目根目录提供 `docker-compose.yml`（SQLite 单后端 + Nginx）：

```bash
cp .env.example .env      # 在项目根目录创建 .env 并配置强 JWT_SECRET / CORS_ORIGIN
docker compose up -d --build
docker compose logs -f backend
```

- 数据卷：`collabdocs_db`（数据库）、`collabdocs_data`（运行数据）
- 首次启动时容器入口脚本会自动执行 `prisma db push` 初始化数据卷内的 SQLite 数据库
- 对外访问经 Nginx（80/443），前端与 API 同源

## 6. 数据迁移（从旧机器迁移）

1. 停止旧服务（避免写入中断）
2. 备份旧机器数据：

   ```bash
   cd backend
   npm run backup
   ```

   备份位于 `backend/backups/<时间戳>/`，包含 `dev.db` 与 `data/`
3. 将备份内容复制到新机器对应位置：
   - `dev.db` → `backend/prisma/dev.db`
   - `data/` → `backend/data/`
4. 按第 2、3 节安装与配置新环境，启动服务
5. 用 admin 登录验证文档、成员、权限、推送记录是否完整

## 7. HTTPS 配置（生产必须）

1. 将证书放入项目根目录 `ssl/`（如 `fullchain.pem`、`privkey.pem`）
2. 编辑 `nginx.conf`：
   - 打开 `server { listen 80; … return 301 https://… }` 的注释
   - 新增 443 server 块并引用证书
3. 重启 Nginx
4. 将 `CORS_ORIGIN` 更新为 `https://<域名>`

## 8. 备份与恢复

```bash
cd backend
npm run backup
```

恢复步骤：停止服务 → 用备份覆盖 `backend/prisma/dev.db` 与 `backend/data/` → 重启服务。

建议：每日定时执行备份，并将 `backend/backups/` 同步到独立存储。

## 9. 升级与回滚

```bash
git pull                    # 拉取新版本
cd backend
npm install                 # 依赖有变化时需要
npm run build
pm2 restart collabdocs      # 或重启对应服务
```

- 升级前先备份
- 回滚：`git checkout <上一个稳定提交>` → 重新 `npm install && npm run build` → 重启
- 数据库结构变更需执行 `npx prisma db push`（升级前请先备份）

## 10. 上线检查清单

- [ ] `NODE_ENV=production`
- [ ] `JWT_SECRET` 为随机强密钥
- [ ] `CORS_ORIGIN` 只包含真实访问地址
- [ ] 已修改默认账号密码（admin / editor / viewer）
- [ ] 已启用 HTTPS
- [ ] 防火墙只开放必要端口
- [ ] 已配置定时备份
- [ ] 使用 admin 与一个厂别账号分别验证：文档可见性、编辑、导出、推送通知

## 11. 常见问题

| 现象 | 排查 |
| --- | --- |
| 启动报「生产环境必须配置强 JWT_SECRET」 | 按第 3 节生成并配置密钥 |
| 无法访问页面 | 确认进程监听 3000 端口、防火墙放行、Nginx 代理配置 |
| 用户看不到数据行 | 确认用户厂别与表格首列厂别一致；表格首列为空或厂别未识别时会展示全部（超管） |
| 推送没有收到 | 确认末列周期格式（如 `1d`）、行厂别有对应账号、服务时间正确 |
| 导入失败 | 检查文件格式（xlsx/csv/tsv）、大小限制与表头 |
