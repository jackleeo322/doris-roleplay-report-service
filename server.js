import express from "express";
import pg from "pg";
import crypto from "node:crypto";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

const { Pool } = pg;
const app = express();
app.use(express.json({ limit: "12mb" }));

const required = ["DATABASE_URL", "REPORT_SERVICE_SECRET", "DEEPSEEK_API_KEY"];
for (const key of required) {
  if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`);
}

const PORT = Number(process.env.PORT || 8080);
const MAX_ATTEMPTS = 3;
const REPORT_TIMEOUT_MS = Number(process.env.REPORT_TIMEOUT_MS || 300000);
const LOG_FILE = process.env.LOG_FILE || "/app/data/report-service.log";
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSLMODE === "disable" ? false : { rejectUnauthorized: false },
});

function event(level, name, fields = {}) {
  const entry = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event: name,
    ...fields,
  });
  console[level === "error" ? "error" : "log"](entry);
  void appendFile(LOG_FILE, `${entry}\n`).catch(() => {
    // Console remains available if the mounted volume is temporarily unavailable.
  });
}

const REPORT_PROMPT = `你是一名拥有企业人才测评、B2B 销售胜任力建模与成人学习设计经验的专业测评师。基于用户提供的完整原始逐字稿，输出可给企业管理者使用的证据型销售能力报告。
只把 role=sales 的原话作为销售评分证据；客户发言只作上下文。不得编造销售没有说过的话、产品能力、客户案例或收益数字。
输出严格 JSON：overall(0-100整数), overall_comment(220-350个中文字符), summary, business_result{outcome,conclusion,evidence}, flow_scores[{stage,score,status,evidence,commentary}], turn_reviews[{turn,stage,sales_evidence,customer_response,impact,coaching}], mentor_advice, dimensions(固定八项：需求洞察、价值表达、异议处理、专业用词、表达流利度、沟通结构、客户共情、成交推进；每项 name,score,definition,evidence,problem,suggestion), strengths, weaknesses, learning_plan(3项：priority,action,success_criteria), evidence_quality, next_task。
优势与差距项包含 dimension,title,evidence,analysis,suggestion；evidence 必须为销售原话。flow_scores 按 flowTemplate.stages 输出；没有流程模板时使用开场建立连接、确认关键人、需求挖掘、价值匹配、异议处理、推进下一步。报告必须对正式任务和模拟训练区分措辞；不得做人格、医学或岗位适配判断。`;

function safeJson(value) {
  try { return JSON.parse(value); } catch { return null; }
}

function auth(req, res, next) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const expected = Buffer.from(process.env.REPORT_SERVICE_SECRET);
  const actual = Buffer.from(token);
  if (!token || actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    event("warn", "unauthorized_request", { path: req.path });
    return res.status(401).json({ error: "Unauthorized" });
  }
  return next();
}

function ensureComment(report) {
  const current = String(report.overall_comment || report.summary || "").trim();
  if (current.length >= 200) return report;
  const dimensions = Array.isArray(report.dimensions) ? report.dimensions : [];
  const sorted = [...dimensions].sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
  const strong = sorted[0]?.name || "相对优势维度";
  const weak = sorted.at(-1)?.name || "优先改进维度";
  const supplement = ` 从本次可观察的销售行为看，${strong}是相对稳定的表现，${weak}最可能影响客户判断与后续推进。管理者不宜仅依据单次分数作人员结论，应结合销售原话、证据充分度与后续复测判断能力是否稳定。建议安排同类场景复练，要求员工围绕客户真实业务问题给出可验证的表达，并在结束前确认具体下一步。该结论只反映本次对话情境，不等同于所有客户场景下的固定能力。`;
  return { ...report, overall_comment: (current + supplement).slice(0, 350) };
}

async function callDeepSeek(jobId, payload) {
  const transcriptLines = Array.isArray(payload.transcript) ? payload.transcript.length : 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPORT_TIMEOUT_MS);
  const started = Date.now();
  event("info", "deepseek_request_started", {
    jobId,
    model: process.env.DEEPSEEK_REPORT_MODEL || "deepseek-v4-pro",
    transcriptLines,
    timeoutMs: REPORT_TIMEOUT_MS,
  });
  try {
    const response = await fetch(`${String(process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}`,
      },
      body: JSON.stringify({
        model: process.env.DEEPSEEK_REPORT_MODEL || "deepseek-v4-pro",
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: `${String(payload.reportPrompt || "").trim()}\n\n${REPORT_PROMPT}` },
          // The complete original transcript is intentionally sent in one request.
          { role: "user", content: JSON.stringify(payload) },
        ],
      }),
      signal: controller.signal,
    });
    const text = await response.text();
    event("info", "deepseek_response_received", {
      jobId,
      httpStatus: response.status,
      durationMs: Date.now() - started,
      responseBytes: text.length,
    });
    if (!response.ok) throw new Error(`DeepSeek HTTP ${response.status}`);
    const content = safeJson(text)?.choices?.[0]?.message?.content || "{}";
    const report = safeJson(String(content).replace(/^```json\s*/i, "").replace(/```$/i, ""));
    if (!report) throw new Error("DeepSeek returned invalid report JSON");
    return ensureComment(report);
  } catch (error) {
    const message = error instanceof Error ? error.message : "DeepSeek request failed";
    event("error", "deepseek_request_failed", { jobId, durationMs: Date.now() - started, message });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function processJob(id) {
  try {
    // Claim the task atomically. Only one worker can change queued -> processing.
    const { rows } = await pool.query(
      "UPDATE report_jobs SET status='processing', attempts=attempts+1, error=NULL, updated_at=NOW() WHERE id=$1 AND status IN ('queued','retrying') RETURNING *",
      [id],
    );
    const job = rows[0];
    if (!job) {
      event("info", "job_not_claimed", { jobId: id });
      return;
    }
    const attempt = Number(job.attempts || 0);
    event("info", "report_job_started", { jobId: id, attempt, transcriptLines: Array.isArray(job.payload?.transcript) ? job.payload.transcript.length : 0 });
    try {
      const report = await callDeepSeek(id, job.payload);
      await pool.query("UPDATE report_jobs SET status='completed', report=$2, error=NULL, updated_at=NOW() WHERE id=$1", [id, JSON.stringify(report)]);
      event("info", "report_job_completed", { jobId: id, attempt, overall: Number(report.overall || 0) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Report generation failed";
      const status = attempt >= MAX_ATTEMPTS ? "failed" : "queued";
      await pool.query("UPDATE report_jobs SET status=$2, error=$3, updated_at=NOW() WHERE id=$1", [id, status, message.slice(0, 500)]);
      event("error", "report_job_failed", { jobId: id, attempt, nextStatus: status, message });
      if (status === "queued") {
        const delayMs = 5000 * attempt;
        event("info", "report_job_retry_scheduled", { jobId: id, attempt, delayMs });
        setTimeout(() => void processJob(id), delayMs);
      }
    }
  } catch (error) {
    event("error", "report_job_worker_error", { jobId: id, message: error instanceof Error ? error.message : "unknown" });
  }
}

function expose(row) {
  return {
    id: row.id, status: row.status, attempts: row.attempts, maxAttempts: MAX_ATTEMPTS,
    report: row.report, error: row.error, createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

async function migrate() {
  await pool.query(`CREATE TABLE IF NOT EXISTS report_jobs (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    payload JSONB NOT NULL, report JSONB, error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
  // A deploy can interrupt an in-flight model request. Let its durable task retry.
  const recovered = await pool.query("UPDATE report_jobs SET status='queued', error=COALESCE(error, '服务重启后自动恢复'), updated_at=NOW() WHERE status='processing'");
  event("info", "database_ready", { recoveredProcessingJobs: recovered.rowCount || 0 });
}

app.use((req, res, next) => {
  const started = Date.now();
  res.on("finish", () => event("info", "http_request", { method: req.method, path: req.path, status: res.statusCode, durationMs: Date.now() - started }));
  next();
});

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  } catch (error) {
    event("error", "health_check_failed", { message: error instanceof Error ? error.message : "unknown" });
    res.status(503).json({ ok: false });
  }
});

app.post("/v1/report-jobs", auth, async (req, res) => {
  const id = String(req.body.id || crypto.randomUUID());
  const payload = req.body.payload;
  if (!payload || !Array.isArray(payload.transcript)) return res.status(422).json({ error: "Full transcript is required" });
  const salesTurns = payload.transcript.filter((line) => line?.role === "sales" && String(line?.text || "").trim()).length;
  if (!salesTurns) return res.status(422).json({ error: "Sales transcript is required" });

  const result = await pool.query(
    "INSERT INTO report_jobs(id,status,attempts,payload) VALUES($1,'queued',0,$2) ON CONFLICT (id) DO UPDATE SET status='queued',attempts=0,error=NULL,payload=EXCLUDED.payload,updated_at=NOW() WHERE report_jobs.status <> 'completed' RETURNING *",
    [id, JSON.stringify(payload)],
  );
  const { rows } = result.rows.length ? result : await pool.query("SELECT * FROM report_jobs WHERE id=$1", [id]);
  event("info", "report_job_accepted", { jobId: id, createdOrReset: result.rows.length > 0, transcriptLines: payload.transcript.length, salesTurns });
  void processJob(id);
  return res.status(202).json({ job: expose(rows[0]) });
});

app.get("/v1/report-jobs/:id", auth, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM report_jobs WHERE id=$1", [req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Not found" });
  return res.json({ job: expose(rows[0]) });
});

app.post("/v1/report-jobs/:id/retry", auth, async (req, res) => {
  const result = await pool.query(
    "UPDATE report_jobs SET status='queued',attempts=0,error=NULL,updated_at=NOW() WHERE id=$1 AND status <> 'completed' RETURNING *",
    [req.params.id],
  );
  if (!result.rows[0]) {
    const found = await pool.query("SELECT id,status FROM report_jobs WHERE id=$1", [req.params.id]);
    if (!found.rows[0]) return res.status(404).json({ error: "Not found" });
    return res.status(409).json({ error: "Completed reports cannot be retried" });
  }
  event("info", "report_job_manual_retry", { jobId: req.params.id });
  void processJob(req.params.id);
  return res.status(202).json({ job: expose(result.rows[0]) });
});

await mkdir(path.dirname(LOG_FILE), { recursive: true });
await migrate();
app.listen(PORT, () => event("info", "service_started", { port: PORT, logFile: LOG_FILE, timeoutMs: REPORT_TIMEOUT_MS }));
