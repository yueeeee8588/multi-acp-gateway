# Multi-ACP Gateway 项目工程与交付规约

## 1. 私密仓库直推规约

- 每次在本仓库完成代码或配置改动，并通过对应验证（如类型检查与相关单元测试）后，**直接提交并推送到私密远程仓库 `origin/main`**（无需再次二次确认）。
- 提交前必须先检查 `git diff --cached --name-status` 与新增 diff，确保绝不包含 `.env`、`*.db*`、`master.key`、`backups/`、`node_modules/` 或任何明文 API Key / OAuth Token / Cookie。
- 仅暂存本次任务相关的文件路径，严禁把工作区里无关的其他未提交修改一并混入提交；严禁使用 `--force` 强推。

## 2. 8048 单一真源目录布局

- 实际运行目录 `C:\Users\asus\AppData\Local\Programs\MultiAcpGateway\services\agy-gemini-8048\src` 与 `tests` 通过 Windows Directory Junction 指向本仓库 `acp-gateway-8048\src` 与 `acp-gateway-8048\tests`。
- 后续修改 8048 源码直接在本仓库 `acp-gateway-8048` 进行，运行态即刻保持单一真源同步；`data/`、`node_modules/` 与 `backups/` 继续保留在纯英文运行目录内。

## 3. 测试隔离与防风控红线

- 运行 8048 `bun test` 前必须显式清空或隔离 `AGY_DB_PATH`（例如 `$env:AGY_DB_PATH=""`），避免测试逻辑误读写生产 `data/gateway.db`。
- 任何性能与冷热连接优化均不得削弱既有防风控护栏：严禁放宽单号/同出口 IP 并发上限、请求间隔（`minAccountRequestIntervalMs` / `minExitIpRequestIntervalMs`）、随机 jitter、60 秒 worker spawn 上限、冷却退避与 429 重试阈值、`strictProxyBinding`，严禁通过假消息空跑保活或跨账号/跨代理共享会话状态。
