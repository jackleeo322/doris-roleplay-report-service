# Doris Roleplay Report Service

Railway 部署步骤：

1. 在同一 Railway Project 中新增 **PostgreSQL** 服务；Railway 会为本服务提供 `DATABASE_URL`。
2. 从 GitHub 部署本仓库。
3. 在服务 Variables 中配置：
   - `DEEPSEEK_API_KEY`（Secret）
   - `DEEPSEEK_BASE_URL=https://api.deepseek.com`
   - `DEEPSEEK_REPORT_MODEL=deepseek-v4-pro`
   - `REPORT_SERVICE_SECRET`（随机长字符串，Secret）
   - `DATABASE_URL=${{Postgres.DATABASE_URL}}`
4. 在 Settings → Networking 生成 Public Domain。
5. 用 `GET /health` 检查服务；站点将通过 Bearer `REPORT_SERVICE_SECRET` 调用 `/v1/report-jobs`。

服务接收完整原始逐字稿并在后台一次性调用 DeepSeek，最长等待 180 秒；任务与报告持久化在 PostgreSQL 中。
