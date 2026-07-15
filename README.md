# Doris 报告任务服务

替换 Railway 服务的 `server.js` 和 `package.json` 后重新部署。

## 必填变量

- `DATABASE_URL`
- `REPORT_SERVICE_SECRET`
- `DEEPSEEK_API_KEY`
- `DEEPSEEK_REPORT_MODEL=deepseek-v4-pro`

可选：`DEEPSEEK_BASE_URL`、`REPORT_TIMEOUT_MS=300000`、`LOG_FILE=/app/data/report-service.log`。

## 持久化日志

在 Railway 给**报告服务本身**添加 Volume，并挂载到 `/app/data`。部署后在 Console 执行：

```bash
tail -n 200 /app/data/report-service.log
tail -f /app/data/report-service.log
```

日志记录任务接收、开始、DeepSeek 请求与返回、重试、完成和失败；不会记录密钥或逐字稿正文。
