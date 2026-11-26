# CollabDocs · 多人在线协作表格系统

面向制造企业班组场景的在线协作表格平台：支持多人实时编辑、细粒度权限、**厂别（工厂）数据隔离**、**周期任务自动推送与超期预警**、修改追溯与导出。

![文档列表](docs/images/screenshot-list.png)
![表格编辑](docs/images/screenshot-editor.png)

## 功能特性

### 协作表格
- 导入 Excel / CSV / TSV 文件，自动识别表头与列结构
- 单元格编辑、行列增删、字段重命名、字段锁定；双击编辑，单击保持编辑态
- 类 Excel 公式引擎：`=A2=B2`、`=IF(A2=B2,"相同","不同")`、`=SUM(A1:B5)`，支持 `IF / AND / OR / NOT / SUM / AVERAGE / COUNT / MAX / MIN / CONCAT / ROUND / ABS / LEN / TRIM / UPPER / LOWER`，区域引用与循环引用保护
- 公式栏、多用户实时同步（按文档房间广播 + 轮询兜底）、撤销/重做
- 单元格级冲突检测：提交时校验旧值，已被他人修改则返回 409 并自动刷新为最新内容
- 列宽按内容自适应

### 权限与厂别隔离
- 系统角色（超管 / 管理员 / 编辑 / 查看）+ 自定义角色 + 10 项细粒度权限（导入、导出、编辑单元格、行列增删、字段重命名、成员管理、删除文档等）
- 厂别体系：`S1 / S2 / W2 / W8 / W15`，新增成员与批量导入均校验厂别
- **后端行级隔离**：非超管只能读取、编辑、删除、导出本厂别的行；厂别列不可篡改；接口返回真实行号映射，保证编辑索引与数据一致

### 周期任务与推送
- 计划表规范：**首列 = 厂别**，**末列 = 推送周期**（`1d` / `2w` / `3m`，数字可调），系统自动识别列与周期
- 推送节奏：
  - 天任务：每日 `08:30`
  - 周任务：每周日 `24:00`（周中导入则从第一个周日 24:00 开始）
  - 月任务：每月最后一天 `24:00`（月中导入则从第一个月底 24:00 开始）
- 按行所属厂别**定向推送**给对应账号（站内通知中心 + 浏览器桌面通知 + 铃铛未读数）
- **超期预警**：行最近修改时间超过其周期时整行标红，前端每 30 秒自动刷新

### 修改追溯与导出
- 每一行展示最新修改时间与修改人，保存、行增删后自动对齐
- 导出 XLSX / CSV：**修改记录**（仅包含被修改过的行，按修改时间倒序）+ **操作日志**工作表；非超管导出自动按厂别过滤

### 成员管理
- 新增成员（厂别 / 姓名 / 工卡号）、批量导入（CSV/XLSX）
- 成员配置弹窗双页签：个人信息（厂别、姓名、工卡号、重置密码）与权限分配

## 技术栈

| 层 | 技术 |
| --- | --- |
| 前端 | 单文件 HTML + 原生 JavaScript（无构建步骤），Socket.IO Client，SheetJS（导入解析） |
| 后端 | Node.js 20 + Express + TypeScript，Socket.IO |
| 数据 | Prisma ORM + SQLite（零外部依赖，开箱即用） |
| 安全 | JWT 鉴权、bcrypt 密码哈希、Helmet 安全头、CORS 白名单、登录/全局限流、Socket 鉴权 |
| 部署 | Dockerfile / docker-compose（SQLite 单后端 + Nginx），一键备份脚本 |

## 架构

```mermaid
flowchart LR
  B[浏览器<br/>单页应用] -- HTTP /api --> E[Express 服务]
  B -- WebSocket --> S[Socket.IO]
  E --> P[(Prisma)]
  P --> D[(SQLite dev.db)]
  E --> F[/backend/data<br/>运行数据/]
  T[周期推送调度器<br/>每 30s] --> P
  T -- 定向推送 --> S
```

后端一个进程同时提供：前端页面、REST API、WebSocket、周期推送调度器。前端为单文件页面（`demo/collab-docs-demo.html`），无需单独构建。

更多设计细节见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 快速开始

前置要求：Node.js 20 LTS（无需 MySQL / Redis）。

```bash
cd backend
npm install          # 安装依赖并生成 Prisma Client
npm run db:push      # 首次初始化本地 SQLite 数据库表结构
npm run build        # 编译 TypeScript 到 dist/
node dist/app.js     # 或 npm start（非生产模式首次空库自动写入虚构示例数据）

npm run smoke        # 可选：一键冒烟测试（独立端口 + 独立临时库）
npm run test:security # 可选：安全与权限回归测试（独立端口 + 独立临时库）
```

打开 <http://localhost:3000>，非生产模式（或设置 `SEED_DEMO_DATA=true`）首次空库启动会自动生成虚构演示账号：

| 账号 | 密码 | 角色 | 厂别 |
| --- | --- | --- | --- |
| admin | admin123 | 超级管理员 | 管理部（可见全部厂别） |
| editor | admin123 | 编辑 | S1 |
| viewer | admin123 | 查看 | S2 |

> 生产环境（`NODE_ENV=production`）首次空库默认仅创建 `admin`（可通过 `INIT_ADMIN_PASSWORD` 指定，未指定则生成随机一次性初密并提示首次登录改密），不会重置已有账号密码或文档数据。上线前请按 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) 配置强 JWT 密钥与 HTTPS。

## 计划表规范

导入的表格按以下约定被自动识别：

```text
| 厂别 | 任务内容            | 负责人 | 推送周期 |
|------|---------------------|--------|----------|
| S1   | 晨会安全宣讲与点检  | 张三   | 1d       |
| S2   | 物料盘点上报表      | 王五   | 1w       |
| W8   | 月度设备保养        | 孙七   | 1m       |
```

- 首列识别：列名含「厂别 / 工厂 / 厂区 / 部门」，或值形如 `S1`、`W2` 且占比 ≥ 50%
- 末列识别：列名含「周期 / 频率 / 频次」，或值形如 `1d`、`2w`、`3m` 且占比 ≥ 50%
- 识别结果会显示在编辑器底部状态栏（如「已自动识别：首列=厂别、末列=周期」）

## 部署

- 方式一（推荐，单机/局域网）：按上文快速开始，配合 pm2 或系统服务常驻
- 方式二（Docker）：`docker compose up -d --build`（SQLite + Nginx，见 `docker-compose.yml`）
- 数据备份：`cd backend && npm run backup`，备份输出到 `backend/backups/<时间戳>/`

完整步骤（含服务器准备、数据迁移、HTTPS、升级回滚、检查清单）见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

## 安全设计

- 密码使用 bcrypt 哈希存储；新建/批量导入成员生成独立随机初密并在首次登录提示改密，改密或管理员重置密码后通过 `tokenVersion` 立即吊销旧令牌
- JWT 鉴权，生产环境强制要求强随机密钥（弱密钥与公开模板占位串直接拒绝启动）；每次请求与 Socket 事件均校验数据库实时账号状态、厂别与权限
- 系统角色（`systemRole`）与文档级角色严格分离，禁止通过文档建表或显示名称提权
- 文档列表、详情、PUT/PATCH、导入导出、操作日志及周期状态接口均要求显式授权，已软删除文档彻底禁止访问并取消在途推送
- 厂别隔离在后端以 fail-closed 模式强制执行（空厂别不放行；读、写、PUT 合并、操作日志、导出、Socket 广播与推送调度统一按厂别过滤）
- 生产环境默认关闭自助注册（`ALLOW_SELF_REGISTER=true` 可开启），账号由管理员创建
- 前端输出统一转义（含表内操作人、在线成员提示等）、CSV 公式与单独回车转义、XLSX 单元格标量化、公式计算设访问与长度预算
- Helmet 安全头 + 可配置 CORS 白名单 + 登录/上传/全局限流

安全审查与回归验证记录见 [docs/SECURITY.md](docs/SECURITY.md)。

## 数据与备份

| 数据 | 位置 |
| --- | --- |
| 数据库（用户/文档/权限） | `backend/prisma/dev.db` |
| 运行数据（推送跟踪、通知、用户同步） | `backend/data/` |
| 导出的备份 | `backend/backups/` |

迁移到新机器时复制 `dev.db` 与 `data/` 即可。

## 目录结构

```text
CollabDocs/
├── backend/                 # 后端服务（Express + Prisma + Socket.IO）
│   ├── prisma/              # 数据库 schema 与 SQLite 文件
│   ├── scripts/             # 一键备份、冒烟测试
│   ├── src/
│   │   ├── config/          # 数据库、厂别、JWT 配置
│   │   ├── middleware/      # 错误处理、限流
│   │   ├── routes/          # 认证、文档、权限、成员、定时推送
│   │   ├── services/        # 权限解析、调度器、数据存储
│   │   ├── socket/          # 实时协同
│   │   └── app.ts           # 服务入口
│   ├── Dockerfile / entrypoint.sh
│   └── .env.example         # 环境变量模板
├── demo/
│   └── collab-docs-demo.html  # 前端单页应用
├── docs/                    # 架构、部署、项目复盘
├── test-data/sample-data.csv  # 导入示例文件
├── docker-compose.yml
└── nginx.conf
```

## 已知限制与路线图

- 登录 token 目前存储于 `localStorage`，后续可迁移至 HttpOnly Cookie
- SQLite 适合单机/小团队规模，后续可适配 PostgreSQL / MySQL
- 协同采用「按文档房间广播 + 单元格冲突检测」，尚未引入 CRDT/OT 级并发编辑
- 生产环境默认关闭自助注册，新增账号需管理员在成员管理中创建
- Docker 部署需在目标 Linux 服务器上验证一次
- 暂未提供移动端适配与邮件/企业微信等外部推送通道

## 文档

- [架构设计](docs/ARCHITECTURE.md)
- [部署手册](docs/DEPLOYMENT.md)
- [安全审查记录](docs/SECURITY.md)
- [项目复盘：开发流程、关键难题与解法](docs/PROJECT-STORY.md)

## License

[MIT](LICENSE)
