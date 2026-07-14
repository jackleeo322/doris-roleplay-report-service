import express from "express";
import pg from "pg";
import crypto from "node:crypto";

const { Pool } = pg;
const app = express();
app.use(express.json({ limit: "12mb" }));

const required = ["DATABASE_URL", "REPORT_SERVICE_SECRET", "DEEPSEEK_API_KEY"];
for (const key of required) if (!process.env[key]) throw new Error(`Missing required environment variable: ${key}`);
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSLMODE === "disable" ? false : { rejectUnauthorized: false } });
const PORT = Number(process.env.PORT || 3000);
const MAX_ATTEMPTS = 3;
const REPORT_TIMEOUT_MS = 180000;

const REPORT_PROMPT = `你是一名拥有企业人才测评、B2B 销售胜任力建模与成人学习设计经验的专业测评师。基于用户提供的完整原始逐字稿，输出可给企业管理者使用的证据型销售能力报告。
只把 role=sales 的原话作为销售评分证据；客户发言只作上下文。不得编造销售没有说过的话、产品能力、客户案例或收益数字。
输出严格 JSON：overall(0-100整数), overall_comment(220-350个中文字符), summary, business_result{outcome,conclusion,evidence}, flow_scores[{stage,score,status,evidence,commentary}], turn_reviews[{turn,stage,sales_evidence,customer_response,impact,coaching}], mentor_advice, dimensions(固定八项：需求洞察、价值表达、异议处理、专业用词、表达流利度、沟通结构、客户共情、成交推进；每项 name,score,definition,evidence,problem,suggestion), strengths, weaknesses, learning_plan(3项：priority,action,success_criteria), evidence_quality, next_task。
优势与差距项包含 dimension,title,evidence,analysis,suggestion；evidence 必须为销售原话。flow_scores 按 flowTemplate.stages 输出；没有流程模板时使用开场建立连接、确认关键人、需求挖掘、价值匹配、异议处理、推进下一步。报告必须对正式任务和模拟训练区分措辞；不得做人格、医学或岗位适配判断。`;

function auth(req, res, next) {
  const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!token || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(process.env.REPORT_SERVICE_SECRET))) return res.status(401).json({ error: "Unauthorized" });
  next();
}

function safeJson(value) { try { return JSON.parse(value); } catch { return null; } }

async function migrate() {
  await pool.query(`CREATE TABLE IF NOT EXISTS report_jobs (
    id TEXT PRIMARY KEY, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    payload JSONB NOT NULL, report JSONB, error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`);
}

function ensureComment(report) {
  const current = String(report.overall_comment || report.summary || "").trim();
  if (current.length >= 200) return report;
  const dims = Array.isArray(report.dimensions) ? report.dimensions : [];
  const sorted = [...dims].sort((a, b) => Number(b.score || 0) - Number(a.score || 0));
  const strong = sorted[0]?.name || "相对优势维度";
  const weak = sorted.at(-1)?.name || "优先改进维度";
  const supplement = ` 从本次可观察的销售行为看，${strong}是相对稳定的表现，${weak}最可能影响客户判断与后续推进。管理者不宜仅依据单次分数作人员结论，应结合销售原话、证据充分度与后续复测判断能力是否稳定。建议安排同类场景复练，要求员工围绕客户真实业务问题给出可验证的表达，并在结束前确认具体下一步。该结论只反映本次对话情境，不等同于所有客户场景下的固定能力。`;
  return { ...report, overall_comment: (current + supplement).slice(0, 350) };
}

async function callDeepSeek(payload) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPORT_TIMEOUT_MS);
  try {
    const response = await fetch(`${String(process.env.DEEPSEEK_BASE_URL || "https://api.deepseek.com").replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.DEEPSEEK_API_KEY}` },
      body: JSON.stringify({ model: process.env.DEEPSEEK_REPORT_MODEL || "deepseek-v4-pro", temperature: 0.2, response_format: { type: "json_object" }, messages: [{ role: "system", content: `${String(payload.reportPrompt || "").trim()}\n\n${REPORT_PROMPT}` }, { role: "user", content: JSON.stringify(payload) }] }),
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`DeepSeek HTTP ${response.status}`);
    const content = safeJson(text)?.choices?.[0]?.message?.content || "{}";
    const report = safeJson(String(content).replace(/^```json\s*/i, "").replace(/```$/i, ""));
    if (!report) throw new Error("DeepSeek returned invalid report JSON");
    return ensureComment(report);
  } finally { clearTimeout(timer); }
}

async function processJob(id) {
  const { rows } = await pool.query("SELECT * FROM report_jobs WHERE id = $1 FOR UPDATE", [id]);
  const job = rows[0];
  if (!job || job.status === "completed" || job.status === "processing") return;
  const attempt = Number(job.attempts || 0) + 1;
  await pool.query("UPDATE report_jobs SET status='processing', attempts=$2, error=NULL, updated_at=NOW() WHERE id=$1", [id, attempt]);
  try {
    const report = await callDeepSeek(job.payload);
    await pool.query("UPDATE report_jobs SET status='completed', report=$2, error=NULL, updated_at=NOW() WHERE id=$1", [id, JSON.stringify(report)]);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Report generation failed";
    const status = attempt >= MAX_ATTEMPTS ? "failed" : "queued";
    await pool.query("UPDATE report_jobs SET status=$2, error=$3, updated_at=NOW() WHERE id=$1", [id, status, message.slice(0, 500)]);
    if (status === "queued") setTimeout(() => void processJob(id), 5000 * attempt);
  }
}

function expose(row) { return { id: row.id, status: row.status, attempts: row.attempts, maxAttempts: MAX_ATTEMPTS, report: row.report, error: row.error, createdAt: row.created_at, updatedAt: row.updated_at }; }

app.get("/health", async (_req, res) => { try { await pool.query("SELECT 1"); res.json({ ok: true }); } catch { res.status(503).json({ ok: false }); } });
app.post("/v1/report-jobs", auth, async (req, res) => {
  const id = String(req.body.id || crypto.randomUUID());
  const payload = req.body.payload;
  if (!payload || !Array.isArray(payload.transcript)) return res.status(422).json({ error: "Full transcript is required" });
  await pool.query("INSERT INTO report_jobs(id,status,attempts,payload) VALUES($1,'queued',0,$2) ON CONFLICT (id) DO NOTHING", [id, JSON.stringify(payload)]);
  void processJob(id);
  const { rows } = await pool.query("SELECT * FROM report_jobs WHERE id=$1", [id]);
  res.status(202).json({ job: expose(rows[0]) });
});
app.get("/v1/report-jobs/:id", auth, async (req, res) => { const { rows } = await pool.query("SELECT * FROM report_jobs WHERE id=$1", [req.params.id]); if (!rows[0]) return res.status(404).json({ error: "Not found" }); res.json({ job: expose(rows[0]) }); });
app.post("/v1/report-jobs/:id/retry", auth, async (req, res) => { await pool.query("UPDATE report_jobs SET status='queued',attempts=0,error=NULL,updated_at=NOW() WHERE id=$1", [req.params.id]); void processJob(req.params.id); res.status(202).json({ ok: true }); });

await migrate();
app.listen(PORT, () => console.log(`Doris report service listening on ${PORT}`));
