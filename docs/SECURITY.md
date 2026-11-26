# 安全审查与加固记录

本项目已完成源码静态审查后的对应加固，并在本地隔离端口与全新临时 SQLite 数据库环境下通过了自动化冒烟测试（`npm run smoke`，10/10）与安全回归测试（`npm run test:security`，44/44）。

## 核心加固项

- **系统权限与文档权限分离**：`User.systemRole` 明确区分系统超管/管理员与普通用户；移除“显示名称含超级管理员”与“文档内 admin 角色”对全局角色/账号管理的提权路径。
- **文档访问与软删除闭环**：移除 `GET /api/documents` 中“超管文档默认所有人可见”残留逻辑；文档列表、详情、`PUT`/`PATCH`、导出、日志、`GET /api/tasks/rows` 及成员接口均要求显式权限且对软删除文档返回 404；调度器 `pushRow` 派发前二次校验文档未删除且接收者具备访问权限。
- **会话实时性与密钥校验**：`User.tokenVersion` 在自主改密、管理员重置密码或调整系统角色时自增，HTTP 中间件、`/api/auth/me` 与 Socket 实时回查数据库状态（含最新厂别 `department`）；`jwt.ts` 拦截公开示例占位密钥与低熵密钥。
- **初始化与初始凭据安全**：仓库移除预置二进制 `dev.db`，改为 `prisma db push` 初始化表结构；`seed.ts` 在已有用户时不覆写密码、文档或权限，生产首次空库仅创建 `admin` 并支持 `INIT_ADMIN_PASSWORD` 或生成随机初密；批量/UI 新增成员分配独立随机初密并标记 `mustChangePassword`。
- **厂别隔离与读写一致性**：空厂别采用 fail-closed 拦截；`GET /:id` 的 `data.logs` 与 `GET /:id/logs` 按厂别过滤；`PATCH` 严格校验非负整数索引；`PUT /:id` 执行完整文档授权、结构/锁定列校验与同厂别行安全合并（保留服务器日志与锁定列）。
- **Socket.IO 安全与状态清理**：`join:document` / `document:update` 校验证书实时有效性、文档权限、操作权限及按接收者厂别过滤；空载荷事件防护；切文档/断连清理所有房间；登出/切号退出旧个人房间并清空前端通知缓存。
- **注入、资源与调度健壮性**：补齐表内修改人与在线成员 `title` HTML 转义；CSV 导出对嵌入 `\r` 与前导空白公式进行加引号与转义；XLSX 导入采用流式边界截断，导出强制标量字符串；上传路由挂载 `uploadRateLimit`；公式引擎引入节点记忆化与访问/长度上限；调度器按文档与行隔离异常。

## 已在本地隔离环境通过的自动化验证

- `npm run build`：TypeScript 严格编译通过。
- `npm run smoke`（10/10）：全新 `prisma db push` 空库启动、登录、建表、厂别隔离、乐观锁 409 冲突、XLSX 导出、通知接口。
- `npm run test:security`（44/44）：覆盖上述权限分离、令牌吊销、调厂即时生效、模板密钥拒绝、重启不覆写、空厂别 fail-closed、日志隔离、PUT/PATCH 绕过防护、CSV/XLSX 防护、Socket 跨厂隔离/撤权驱逐/空载荷/断连清理、软删除 404 与在途推送取消、公式记忆化与预算限制。

## 尚需在目标部署环境确认的事项

- Docker Compose 构建与真实 Linux 服务器上的 HTTPS/TLS 反向代理尚未在远程服务器实测。
- 远程 GitHub Actions CI 需在推送远程仓库后确认执行结果。
- `localStorage` 令牌方案依赖严格的 XSS 转义与 CSP 防护；如需更高会话隔离可后续升级为 `HttpOnly` Cookie。

## 报告安全问题

请通过仓库 Issue 或私下联系维护者反馈，避免直接公开可利用细节。
