# CollabDocs 架构设计

## 1. 总体架构

```mermaid
flowchart TB
  subgraph Browser[浏览器]
    UI[单页应用<br>collab-docs-demo.html]
    SC[Socket.IO Client]
  end

  subgraph Server[Node.js 单进程]
    EX[Express<br/>静态页面 + REST API]
    IO[Socket.IO<br/>房间广播 / 定向推送]
    SCH[周期推送调度器<br/>每 30s 扫描]
    AUTH[JWT 鉴权 / 权限解析]
  end

  subgraph Storage[存储]
    DB[(SQLite dev.db<br>Users / Documents / Permissions / Logs)]
    JSON[/backend/data/*.json<br>推送跟踪 / 通知 / 用户同步/]
  end

  UI -- REST --> EX
  SC <--> IO
  EX --> AUTH
  AUTH --> DB
  SCH --> DB
  SCH -- io.to(user) --> IO
  EX --> JSON
  SCH --> JSON
```

- 后端是唯一运行单元：托管前端静态页面、提供 REST API、维护 WebSocket 连接、运行周期推送调度器。
- 前端是**单文件**页面（HTML + 原生 JS），无打包流程，降低部署复杂度。
- 存储在本地完成：SQLite 保存业务数据，`backend/data/*.json` 保存运行时状态（推送跟踪、通知、用户同步导出）。

## 2. 目录与模块

```text
backend/src/
├── app.ts                 # 服务入口：中间件、路由挂载、静态托管、调度器启动
├── config/
│   ├── database.ts        # Prisma 客户端单例
│   ├── factories.ts       # 厂别枚举与校验（S1/S2/W2/W8/W15）
│   └── jwt.ts             # JWT 密钥解析：生产强制强密钥，开发用临时密钥
├── middleware/            # 统一错误处理、登录与全局限流
├── routes/
│   ├── auth.routes.ts     # 注册/登录/me/JWT 中间件
│   ├── document.routes.ts # 文档 CRUD、数据 PATCH、导入、导出、成员权限
│   ├── role.routes.ts     # 角色与权限
│   ├── user.routes.ts     # 人员列表、批量导入、个人信息更新、删除
│   └── task.routes.ts     # 推送通知、行级推送状态
├── services/
│   ├── permissions.ts     # 角色解析、文档权限、系统角色定义
│   ├── taskScheduler.ts   # 周期解析、厂别/周期列识别、推送调度、超期判定
│   ├── taskStore.ts       # 通知与推送跟踪的 JSON 持久化
│   └── userJson.ts        # 用户表 JSON 同步
├── socket/document.handler.ts  # 房间管理、实时广播、Socket 鉴权
└── seed.ts                # 默认账号、角色与示例文档
```

## 3. 数据模型

Prisma（SQLite）主要模型：

| 模型 | 作用 |
| --- | --- |
| `User` | 账号、工卡号、厂别（`department`）、密码哈希、状态 |
| `Role` | 自定义角色与 JSON 权限映射 |
| `Document` | 文档元信息；`settings` 字段以 JSON 保存列、行、日志、锁定列 |
| `Permission` | 文档级成员角色 |
| `OperationLog` | 操作审计（单元格修改、行列操作、导入等） |

`Document.settings` 的结构：

```json
{
  "columns": [{ "name": "厂别", "field": "f", "type": "text", "width": 80 }],
  "rows": [{ "f": "S1", "t": "任务", "p": "1d" }],
  "logs": [{ "time": "…", "user": "管理员", "action": "cell-update",
              "details": { "row": 1, "column": 2, "oldValue": "…", "newValue": "…" } }],
  "lockedCols": ["…"]
}
```

运行时数据（`backend/data/`）：

- `push-track.json`：按 `文档 → 行号 → { firstSeen, lastFired }` 记录推送相位与去重
- `task-notifications.json`：按目标用户存储的推送通知
- `users.json`：用户表的可读导出（同步用）

## 4. 关键流程

### 4.1 登录与鉴权

1. `POST /api/auth/login` 支持用户名、邮箱或工卡号登录，`bcrypt.compare` 校验密码。
2. 登录签发 JWT（包含 id、username、role、displayName、department）。
3. 前端存储 token，所有请求携带 `Authorization: Bearer`。
4. Socket 连接后发送 `user:join`，服务端校验 token 后加入 `user:<id>` 房间；`join:document` 同样校验。

### 4.2 文档编辑与保存

- 单元格提交：`PATCH /api/documents/:id/data`（`cell-update`），服务端把变更写入 `settings.rows`、追加 `logs`、写入 `OperationLog`，并向房间广播。
- 单元格提交携带 `expectedValue`（乐观并发控制）：若服务端当前值与期望值不一致，返回 `409`，前端提示「已被他人修改」并刷新为最新内容。
- 整表保存：`PUT /api/documents/:id`，写入完整 `settings`；未携带 `logs` 时保留原有日志，避免清空「修改时间/修改人」。
- 行增删：`row-add` / `row-delete` 操作会同步平移 `logs[].details.row`，保证修改时间始终对应正确行；前端本地日志同样平移。
- 前端 3 秒轮询文档版本作为兜底，与 WebSocket 广播互补。

### 4.2.1 实时协同的房间与消息

- 每个打开的文档对应一个 Socket 房间 `doc:<documentId>`，切换/关闭文档时先 `leave:document` 再加入新房间；
- 服务端转发时附带 `documentId`，前端只处理与当前文档一致的消息，杜绝多文档串数据；
- 单元格更新按行号定位并直接应用；行/列结构变化与 `fullSync` 触发「从服务端重载」，确保厂别过滤与真实行号映射一致；
- 服务端对转发的操作做白名单与大小校验（单元格值 ≤ 10KB，整表同步 ≤ 2MB）。

### 4.3 厂别行级隔离（后端强制）

1. **识别厂别列**：首列列名匹配「厂别/工厂/厂区/部门」，或值形如 `S1`、`W2` 且占比 ≥ 50%。
2. **读取过滤**：非超管读取文档时，`GET /api/documents/:id` 只返回本厂别行，并附带：
   - `rowReal`：显示位置到真实行号的映射
   - `rowTotal`：过滤前的总行数
3. **前端映射**：编辑器以 `rowReal` 渲染真实行号，单元格编辑/删除/推送状态都以真实行号与后端交互，避免过滤后索引错位。
4. **写入校验**：PATCH 接口对非超管校验目标行厂别；厂别列禁止修改、删除、重命名；新增行由服务端自动写入用户厂别。
5. **导出过滤**：非超管导出的「修改记录」与「操作日志」只包含本厂别数据。
6. **推送状态过滤**：`/api/tasks/rows` 同样限制为本厂别。

### 4.4 周期解析与推送调度

- 周期格式：`<数字><单位>`，单位 `d=天 / w=周 / m=月`，如 `1d`、`2w`、`3m`。
- 末列识别规则与厂别列一致（列名或值占比）。
- 推送时刻：
  - 天任务：以该行最近修改时间（无修改则首次扫描时间）为相位，每日 `08:30` 推送
  - 周任务：固定「周日 24:00」（周一 00:00），以文档创建时间确定相位；周中导入则从第一个周日 24:00 开始
  - 月任务：固定「每月最后一天 24:00」，月中导入则从第一个月底 24:00 开始
- 幂等与去重：`push-track.json` 记录 `lastFired`，同一周期时刻只推送一次；调度器每 30 秒扫描全部启用文档。
- 定向投递：推送内容按行生成（文档名、行号、厂别、行内容），发送给该行厂别下的所有在职用户，并写入通知记录。

### 4.5 超期预警（标红）

- 每行以「最近修改时间」（来自 `logs`）为起点，加上其周期（周=7 天，月按自然月）得到截止时间。
- 当前时间 ≥ 截止时间即判定超期，前端整行字体标红，并每 30 秒刷新推送状态。

### 4.6 导出

- XLSX（`exceljs`）：
  - `修改记录` 工作表：仅被修改过的行，每行附最新修改时间/修改人，按修改时间倒序
  - `操作日志` 工作表：完整操作明细
- CSV：修改记录 + 末尾操作日志段
- 非超管导出按厂别过滤数据行与日志行

## 5. 安全模型

- 密码：bcrypt 哈希，新建/导入成员使用独立随机初始密码与首次改密标记
- 鉴权：JWT（生产环境强制 ≥32 位随机密钥，拒绝弱密钥与模板占位串）；每次 HTTP/Socket 请求实时校验数据库 `status`、`tokenVersion` 与最新厂别
- 授权：系统级 `systemRole` 与文档级角色严格分离；文档列表、详情、PUT/PATCH、导出、日志及定时行状态均须显式授权，软删除文档全面拒绝访问并取消在途推送
- 注册：生产环境默认关闭自助注册（`ALLOW_SELF_REGISTER`），账号由系统管理员/超管创建
- 隔离：厂别行级隔离在后端以 fail-closed 模式执行（含读取、写入、PUT 合并、日志、导出、Socket 广播与调度派发）
- 输出编码：前端所有用户数据渲染统一转义；CSV 导出防御公式与 `\r` 注入；XLSX 强制标量输出
- 传输：Socket 加入房间及转发每步均校验实时 token 与权限；生产建议启用 HTTPS（Nginx 已预留）
- 防护：Helmet 安全头、CORS 白名单、认证/上传/全局限流、流式行列导入边界与公式计算预算

安全审查与验证记录见 [SECURITY.md](SECURITY.md)。

## 6. 设计取舍

| 决策 | 取舍 |
| --- | --- |
| SQLite 而非 MySQL | 零外部依赖、单文件备份迁移；适合单机/小团队，后续可迁移 |
| 单文件前端 | 部署极简、无构建链；代价是文件较大、缺少组件化 |
| `settings` JSON 存表格 | 表格结构灵活、读写简单；代价是无法做细粒度 SQL 查询 |
| 运行时状态用 JSON 文件 | 与业务库解耦，编辑与保存并发不会互相覆盖；代价是单机部署 |
| 厂别隔离下沉后端 + 行号映射 | 安全性提升；代价是前端需维护真实行号映射 |
