#!/usr/bin/env node
// KPI-aligned platform latency benchmark:
// 1. Verifies active status of all platform & tool services (read-only; no GPU jobs submitted).
// 2. Runs Apache JMeter concurrent load + 1s server resource monitoring.
// 3. Concurrently runs Playwright real-browser render completion measurement (measure-platform.cjs).
// 4. Produces unified KPI report (HTML/JSON/CSV) + official JMeter HTML Dashboard.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn, execFileSync } = require("node:child_process");
const {
  buildJmxPlan,
  parseJtlCsv,
  findJMeterBin,
} = require("./performance/jmeter.cjs");

const REPO_ROOT = path.resolve(__dirname, "..");

function option(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  if (i < 0) return fallback;
  if (!process.argv[i + 1] || process.argv[i + 1].startsWith("--"))
    throw new Error("Missing value for --" + name);
  return process.argv[i + 1];
}

if (process.argv.includes("--help")) {
  console.log(`통합 관리 플랫폼 KPI 응답 지연 측정 (JMeter 부하 + 서버 모니터링 + 브라우저 화면 완료)

사용법:
  npm run measure:kpi
  npm run measure:kpi -- --jmeter-vus 10 --browser-vus 1 --repeats 5
  npm run measure:kpi -- --jmeter-vus 10 --browser-vus 1,5 --repeats 5 --target-ms 2500
  npm run measure:kpi -- --base-url http://121.126.210.3:8082 --target-ms 2000

옵션:
  --base-url URL        대상 플랫폼 주소 (기본: http://121.126.210.3:8082)
  --jmeter-vus N        JMeter 동시 가상 사용자 수 (기본: 10)
  --jmeter-rampup SEC   JMeter 램프업 시간(초) (기본: 5)
  --jmeter-think-ms MS  JMeter 요청 간 대기 시간(ms) (기본: 0)
  --jmeter-max-sec SEC  JMeter 최대 실행 시간(초) (기본: 600)
  --browser-vus LIST    Playwright 동시 사용자 목록 (기본: 1, 예: 1,5)
  --repeats N           브라우저 항목별 반복 횟수 (기본: 5)
  --network PROFILE     네트워크 프로파일 (기본: lte, 선택: none|wan|lte|fast-3g)
  --target-ms MS        평균 응답 지연 목표(ms) (기본: 2500, 4차년도 2000)
  --jmeter-bin PATH     JMeter 실행 파일 경로 (미지정 시 자동 탐색)
  --output PATH         새 결과 폴더 (기본: .runtime/kpi-latency/<timestamp>)
`);
  process.exit(0);
}

const base = option(
  "base-url",
  process.env.TEST_BASE_URL || "http://121.126.210.3:8082",
).replace(/\/$/, "");
const jmeterVus = Number(option("jmeter-vus", "10"));
const jmeterRampUp = Number(option("jmeter-rampup", "5"));
const jmeterThinkMs = Number(option("jmeter-think-ms", "0"));
const jmeterMaxSec = Number(option("jmeter-max-sec", "600"));
const browserVus = option("browser-vus", "1");
const repeats = Number(option("repeats", "5"));
const targetMs = Number(option("target-ms", "2500"));
const networkProfile = option("network", "lte");
const excludeScenarios = option("exclude-scenarios", "");
const jmeterBin = findJMeterBin(option("jmeter-bin", ""), REPO_ROOT);
const output = path.resolve(
  option(
    "output",
    path.join(
      REPO_ROOT,
      ".runtime",
      "kpi-latency",
      new Date().toISOString().replace(/[:.]/g, "-"),
    ),
  ),
);

if (
  !Number.isInteger(jmeterVus) ||
  jmeterVus < 1 ||
  jmeterVus > 100 ||
  !Number.isInteger(jmeterRampUp) ||
  jmeterRampUp < 0 ||
  !Number.isInteger(jmeterThinkMs) ||
  jmeterThinkMs < 0 ||
  !Number.isInteger(jmeterMaxSec) ||
  jmeterMaxSec < 10 ||
  !Number.isInteger(repeats) ||
  repeats < 1 ||
  !Number.isFinite(targetMs) ||
  targetMs <= 0
) {
  throw new Error("Invalid numeric options");
}

const PLATFORM_SERVICES = [
  { unit: "datadrift-pipeline-8082", role: "통합 게이트웨이 (Nginx 8082)" },
  { unit: "datadrift-pipeline-web", role: "통합 관리 플랫폼 Web UI" },
  { unit: "datadrift-pipeline-api", role: "Data/MLOps · 드리프트 · 모델 API" },
  { unit: "datadrift-pipeline-worker", role: "모델 학습·평가·추론 워커" },
  { unit: "datadrift-pipeline-vllm-runtime", role: "vLLM 모델 서빙 런타임" },
  { unit: "retail-extract-api", role: "메타데이터 추출 도구 API" },
];

function runCmd(cmd, args, timeout = 5000) {
  try {
    return execFileSync(cmd, args, {
      encoding: "utf8",
      timeout,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (e) {
    return { unavailable: true, message: e.message.split("\n")[0] };
  }
}

function cpuSnapshot() {
  return os.cpus().reduce(
    (a, c) => ({
      idle: a.idle + c.times.idle,
      total: a.total + Object.values(c.times).reduce((x, y) => x + y, 0),
    }),
    { idle: 0, total: 0 },
  );
}

function gpuSnapshot() {
  const raw = runCmd("nvidia-smi", [
    "--query-gpu=index,name,utilization.gpu,memory.used,memory.total",
    "--format=csv,noheader,nounits",
  ]);
  if (typeof raw !== "string") return raw;
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [index, name, utilGpu, memUsedMiB, memTotalMiB] = line
        .split(",")
        .map((s) => s.trim());
      return {
        index: Number(index),
        name,
        utilizationPercent: Number(utilGpu),
        memoryUsedMiB: Number(memUsedMiB),
        memoryTotalMiB: Number(memTotalMiB),
      };
    });
}

function inspectServices() {
  return PLATFORM_SERVICES.map(({ unit, role }) => {
    const raw = runCmd("systemctl", [
      "--user",
      "show",
      unit,
      "-p",
      "ActiveState",
      "-p",
      "SubState",
      "-p",
      "MainPID",
    ]);
    if (typeof raw !== "string") {
      return { unit, role, activeState: "unknown", subState: "unknown", pid: 0 };
    }
    const kv = Object.fromEntries(
      raw
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const idx = line.indexOf("=");
          return [line.slice(0, idx), line.slice(idx + 1)];
        }),
    );
    return {
      unit,
      role,
      activeState: kv.ActiveState || "unknown",
      subState: kv.SubState || "unknown",
      pid: Number(kv.MainPID || 0),
    };
  });
}

async function fetchJson(urlPath) {
  const res = await fetch(base + urlPath, {
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { ok: res.ok, status: res.status, json };
}

async function discoverEndpoints() {
  const [apiHealth, extractHealth, datasetsRes, modelsRes, jobsRes] =
    await Promise.all([
      fetchJson("/api/health"),
      fetchJson("/extract/health").catch(() => ({ ok: false, status: 0 })),
      fetchJson("/api/datasets?current=true"),
      fetchJson("/api/models?summary=true"),
      fetchJson("/api/jobs?summary=true"),
    ]);

  if (!apiHealth.ok)
    throw new Error(`Platform API unhealthy at ${base}/api/health`);

  const datasets = Array.isArray(datasetsRes.json) ? datasetsRes.json : [];
  const models = Array.isArray(modelsRes.json) ? modelsRes.json : [];
  const jobs = Array.isArray(jobsRes.json) ? jobsRes.json : [];

  const musinsa = datasets.find((d) => d.workspace_id === "musinsa");
  const gsshop = datasets.find((d) => d.workspace_id === "gsshop");
  const readyModel = models.find(
    (m) => m.kind === "lora" && m.status === "ready" && m.available,
  );
  const training = jobs.find((j) =>
    ["training", "labeling"].includes(j.request?.kind),
  );
  const evaluation = jobs.find((j) => j.request?.kind === "evaluation");
  const drift = jobs.find((j) => j.request?.kind === "drift");

  const endpoints = [
    { name: "Page: 워크스페이스 목록", path: "/ko/workspaces" },
    { name: "Page: 무신사 데이터", path: "/ko/workspaces/musinsa" },
    { name: "Page: GS SHOP 데이터", path: "/ko/workspaces/gsshop" },
    { name: "Page: 데이터 재구성", path: "/ko/reconstruction" },
    { name: "Page: 모델 목록", path: "/ko/models" },
    ...(readyModel
      ? [{ name: "Page: 학습된 모델 상세", path: `/ko/models/${readyModel.id}` }]
      : []),
    { name: "Page: 모델 학습 설정", path: "/ko/training" },
    { name: "Page: 모델 평가 결과", path: "/ko/evaluation" },
    { name: "Page: 학습 모니터링", path: "/ko/monitoring/training" },
    { name: "Page: 드리프트 분석", path: "/ko/monitoring/drift" },
    { name: "Page: 모델 API 관리", path: "/ko/model-api" },
    { name: "API: 헬스체크", path: "/api/health" },
    { name: "API: 워크스페이스 목록", path: "/api/workspaces" },
    { name: "API: 데이터셋 목록", path: "/api/datasets?current=true" },
    ...(musinsa
      ? [
          {
            name: "API: 무신사 샘플 조회",
            path: `/api/datasets/${musinsa.id}/samples`,
          },
        ]
      : []),
    ...(gsshop
      ? [
          {
            name: "API: GS SHOP 샘플 조회",
            path: `/api/datasets/${gsshop.id}/samples`,
          },
        ]
      : []),
    { name: "API: 모델 요약 목록", path: "/api/models?summary=true" },
    { name: "API: 작업 요약 목록", path: "/api/jobs?summary=true" },
    ...(training
      ? [{ name: "API: 학습 로그 조회", path: `/api/jobs/${training.id}/logs` }]
      : []),
    ...(evaluation
      ? [{ name: "API: 평가 결과 조회", path: `/api/jobs/${evaluation.id}` }]
      : []),
    ...(drift
      ? [{ name: "API: 드리프트 결과 조회", path: `/api/jobs/${drift.id}` }]
      : []),
    { name: "API: 재학습 비교", path: "/api/experiments/relabel-drift" },
    { name: "API: 모델 엔드포인트", path: "/api/model-endpoints" },
    { name: "API: 레이블 스키마", path: "/api/label-schema" },
  ];

  if (extractHealth.ok) {
    endpoints.push({ name: "Tool: 메타데이터 추출기 헬스", path: "/extract/health" });
  }

  return {
    endpoints,
    healthChecks: {
      platformApi: apiHealth,
      metadataExtractor: extractHealth,
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopJMeter(child, jmeterBinPath) {
  if (child.exitCode !== null) return;
  const binDir = path.dirname(jmeterBinPath);
  const shutdownScript = path.join(binDir, "shutdown.sh");
  const stopScript = path.join(binDir, "stoptest.sh");
  if (fs.existsSync(shutdownScript)) {
    try {
      execFileSync(shutdownScript, [], { timeout: 5000, stdio: "ignore" });
    } catch {}
  } else if (fs.existsSync(stopScript)) {
    try {
      execFileSync(stopScript, [], { timeout: 5000, stdio: "ignore" });
    } catch {}
  }
  const exited = await Promise.race([
    new Promise((resolve) => child.once("exit", () => resolve(true))),
    sleep(10000).then(() => false),
  ]);
  if (!exited && child.exitCode === null && fs.existsSync(stopScript)) {
    try {
      execFileSync(stopScript, [], { timeout: 5000, stdio: "ignore" });
    } catch {}
    const exitedAfterStop = await Promise.race([
      new Promise((resolve) => child.once("exit", () => resolve(true))),
      sleep(5000).then(() => false),
    ]);
    if (exitedAfterStop) return;
  }
  if (child.exitCode === null) {
    child.kill("SIGINT");
    const exitedAfterInt = await Promise.race([
      new Promise((resolve) => child.once("exit", () => resolve(true))),
      sleep(5000).then(() => false),
    ]);
    if (!exitedAfterInt && child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  }
}

const escapeHtml = (text) =>
  String(text).replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        ch
      ],
  );

function writeKpiHtml(report) {
  const sec = (ms) => (ms == null ? "—" : (ms / 1000).toFixed(3));
  const pct = (n) => (n == null ? "—" : (n * 100).toFixed(2) + "%");

  const serviceRows = report.services
    .map(
      (s) =>
        `<tr><td>${escapeHtml(s.role)}</td><td><code>${escapeHtml(s.unit)}</code></td><td>${escapeHtml(s.activeState)} (${escapeHtml(s.subState)})</td></tr>`,
    )
    .join("");

  const browserGroupRows = report.browser.groups
    .map((g) => {
      const a = g.itemAverages.all;
      return `<tr>
        <td>동시 ${g.concurrency}명</td>
        <td>${g.overall.successes}/${g.overall.attempts}</td>
        <td>${sec(g.itemAverages.pages.meanMs)}초</td>
        <td>${sec(g.itemAverages.functions.meanMs)}초</td>
        <td><strong>${sec(a.meanMs)}초</strong></td>
        <td>${sec(g.overall.p95Ms)}초</td>
        <td>${sec(g.overall.maxMs)}초</td>
        <td>${a.targetMet ? "충족" : "미충족"}</td>
      </tr>`;
    })
    .join("");

  const jmeterRows = report.jmeter.endpoints
    .map(
      (e) => `<tr>
        <td>${escapeHtml(e.label)}</td>
        <td>${e.successes}/${e.attempts}</td>
        <td>${sec(e.meanMs)}</td>
        <td>${sec(e.p50Ms)}</td>
        <td>${sec(e.p95Ms)}</td>
        <td>${sec(e.maxMs)}</td>
        <td>${e.rps.toFixed(1)}</td>
        <td>${e.failures}</td>
      </tr>`,
    )
    .join("");

  const cpuVals = report.monitor.map((m) => m.hostCpuPercent).filter(Number.isFinite);
  const avgCpu = cpuVals.length
    ? (cpuVals.reduce((a, b) => a + b, 0) / cpuVals.length).toFixed(1)
    : "—";
  const maxCpu = cpuVals.length ? Math.max(...cpuVals).toFixed(1) : "—";

  const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>통합 관리 플랫폼 KPI 응답 지연 측정 보고서</title>
<style>
  body { font: 14px/1.6 system-ui, -apple-system, sans-serif; color: #1a1f29; background: #fff; margin: 0; padding: 32px 24px; }
  main { max-width: 1080px; margin: 0 auto; }
  h1 { font-size: 22px; margin: 0 0 6px; font-weight: 700; }
  h2 { font-size: 16px; margin: 28px 0 10px; padding-bottom: 6px; border-bottom: 1px solid #d5dbe3; font-weight: 600; }
  p.meta { color: #526071; margin: 0 0 20px; font-size: 13px; }
  table { width: 100%; border-collapse: collapse; margin: 8px 0 16px; font-size: 13px; }
  th, td { padding: 8px 10px; border-bottom: 1px solid #e6ebf0; text-align: right; white-space: nowrap; }
  th:first-child, td:first-child { text-align: left; }
  th { color: #475467; font-weight: 600; border-bottom: 1px solid #c9d2dc; }
  code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 12px; }
  .pass { color: #0f766e; font-weight: 600; }
  .fail { color: #b91c1c; font-weight: 600; }
  ul { padding-left: 18px; margin: 8px 0; color: #344054; }
  li { margin: 4px 0; }
</style>
</head>
<body>
<main>
  <h1>통합 관리 플랫폼 응답 지연 시간 측정 보고서</h1>
  <p class="meta">측정 시각: ${escapeHtml(report.startedAt)} ~ ${escapeHtml(report.finishedAt)} · 대상: ${escapeHtml(report.base)} · 목표: 평균 ${sec(report.targetMs)}초 이내</p>

  <h2>1. 핵심 요약 (목표 대비 판정)</h2>
  <table>
    <thead>
      <tr><th>측정 계층</th><th>부하 조건</th><th>표본 (성공/시도)</th><th>평균</th><th>p95</th><th>최대</th><th>오류율</th><th>판정</th></tr>
    </thead>
    <tbody>
      <tr>
        <td>JMeter 부하 · HTTP 응답</td>
        <td>동시 ${report.config.jmeterVus}명 (${report.jmeter.elapsedSeconds.toFixed(1)}초, ${report.jmeter.rps.toFixed(1)} req/s)</td>
        <td>${report.jmeter.overall.successes}/${report.jmeter.overall.attempts}</td>
        <td><strong>${sec(report.jmeter.overall.meanMs)}초</strong></td>
        <td>${sec(report.jmeter.overall.p95Ms)}초</td>
        <td>${sec(report.jmeter.overall.maxMs)}초</td>
        <td>${pct(report.jmeter.overall.errorRate)}</td>
        <td class="${report.jmeter.overall.targetMet ? "pass" : "fail"}">${report.jmeter.overall.targetMet ? "충족" : "미충족"}</td>
      </tr>
      ${report.browser.groups
        .map((g) => {
          const a = g.itemAverages.all;
          const errRate = g.overall.attempts
            ? g.overall.failures / g.overall.attempts
            : 0;
          return `<tr>
            <td>브라우저 화면·기능 완료 (JMeter 부하 중)</td>
            <td>브라우저 ${g.concurrency}명 × ${report.config.repeats}회 (+ JMeter ${report.config.jmeterVus}명)</td>
            <td>${g.overall.successes}/${g.overall.attempts}</td>
            <td><strong>${sec(a.meanMs)}초</strong></td>
            <td>${sec(g.overall.p95Ms)}초</td>
            <td>${sec(g.overall.maxMs)}초</td>
            <td>${pct(errRate)}</td>
            <td class="${a.targetMet ? "pass" : "fail"}">${a.targetMet ? "충족" : "미충족"}</td>
          </tr>`;
        })
        .join("")}
    </tbody>
  </table>

  <h2>2. 활성 서비스·도구 및 서버 자원 모니터링</h2>
  <p class="meta">측정 중 호스트 CPU 평균 ${avgCpu}% / 최대 ${maxCpu}% · 동일 호스트 여부: ${report.environment.sameHost ? "예 (서버·클라이언트 동일 호스트)" : "아니오 (원격 클라이언트)"}</p>
  <table>
    <thead><tr><th>역할</th><th>서비스 단위</th><th>상태</th></tr></thead>
    <tbody>${serviceRows}</tbody>
  </table>

  <h2>3. 브라우저 화면·기능 완료 시간 요약 (JMeter 부하 동시 실행)</h2>
  <table>
    <thead><tr><th>브라우저 동시성</th><th>성공/시도</th><th>화면 평균</th><th>기능 평균</th><th>전체 항목 평균</th><th>p95</th><th>최대</th><th>판정</th></tr></thead>
    <tbody>${browserGroupRows}</tbody>
  </table>
  <p class="meta">상세 회차별 표: <a href="browser/report.html">browser/report.html</a> · <a href="browser/trials.csv">browser/trials.csv</a></p>

  <h2>4. JMeter 엔드포인트별 응답 시간 (초)</h2>
  <table>
    <thead><tr><th>항목</th><th>성공/시도</th><th>평균(초)</th><th>p50(초)</th><th>p95(초)</th><th>최대(초)</th><th>RPS</th><th>실패</th></tr></thead>
    <tbody>${jmeterRows}</tbody>
  </table>
  <p class="meta">Apache JMeter 공식 대시보드: <a href="jmeter-dashboard/index.html">jmeter-dashboard/index.html</a> · 원시 JTL: <code>jmeter-results.jtl</code></p>

  <h2>5. 측정 조건 및 해석 범위</h2>
  <ul>
    <li>Apache JMeter 5.6.3으로 동시 ${report.config.jmeterVus}명 HTTP 부하를 발생시키는 동시에, Playwright Chromium으로 페이지 로드·API·전체 이미지 디코딩·연속 렌더 프레임 완료 시간을 측정했습니다.</li>
    <li>측정 과정에서 신규 GPU 학습·추론 작업이나 데이터 저장/삭제는 수행하지 않았습니다.</li>
    <li>${report.environment.sameHost ? "현재 측정은 서버와 동일한 호스트에서 실행되어 네트워크 RTT가 매우 작습니다. 외부 시험 시 별도 클라이언트 PC에서 --base-url로 동일 명령을 실행할 수 있습니다." : "원격 클라이언트에서 네트워크를 경유해 측정했습니다."}</li>
  </ul>
</main>
</body>
</html>`;
  fs.writeFileSync(path.join(output, "kpi-report.html"), html);
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const startedAt = new Date().toISOString();

  console.log(`=== 통합 관리 플랫폼 KPI 응답 지연 측정 시작 ===`);
  console.log(`대상 주소: ${base}`);
  console.log(
    `부하 조건: JMeter 동시 ${jmeterVus}명 (ramp-up ${jmeterRampUp}s, think ${jmeterThinkMs}ms) + Playwright 동시 ${browserVus}명 × ${repeats}회`,
  );

  // 1. Check active services & endpoints
  const services = inspectServices();
  const gpuBefore = gpuSnapshot();
  const { endpoints, healthChecks } = await discoverEndpoints();

  console.log("\n[1/4] 서비스 활성화 상태 점검");
  for (const s of services) {
    console.log(`  - ${s.role} (${s.unit}): ${s.activeState}/${s.subState}`);
  }
  console.log(`  - JMeter 대상 엔드포인트: ${endpoints.length}개`);

  // 2. Write JMeter test plan
  const jmxPath = path.join(output, "platform-load.jmx");
  const jtlPath = path.join(output, "jmeter-results.jtl");
  const jmeterLogPath = path.join(output, "jmeter.log");
  const jmeterDashboardDir = path.join(output, "jmeter-dashboard");
  const browserOutputDir = path.join(output, "browser");

  const jmxXml = buildJmxPlan({
    baseUrl: base,
    endpoints,
    threads: jmeterVus,
    rampUpSec: jmeterRampUp,
    durationSec: jmeterMaxSec,
    thinkTimeMs: jmeterThinkMs,
  });
  fs.writeFileSync(jmxPath, jmxXml);

  // 3. Start 1s server resource monitoring
  const monitor = [];
  let prevCpu = cpuSnapshot();
  let stage = "jmeter-rampup";
  const monitorTimer = setInterval(() => {
    const nextCpu = cpuSnapshot();
    const idleDiff = nextCpu.idle - prevCpu.idle;
    const totalDiff = nextCpu.total - prevCpu.total || 1;
    monitor.push({
      timestamp: new Date().toISOString(),
      stage,
      hostCpuPercent: Number((100 * (1 - idleDiff / totalDiff)).toFixed(2)),
      loadAverage: os.loadavg(),
      freeMemoryGB: Number((os.freemem() / 1024 ** 3).toFixed(2)),
    });
    prevCpu = nextCpu;
  }, 1000);

  // 4. Launch JMeter in background
  console.log(`\n[2/4] JMeter 부하 시작 (${jmeterBin})`);
  const parsedUrl = new URL(base);
  const jmeterArgs = [
    "-n",
    "-t",
    jmxPath,
    "-l",
    jtlPath,
    "-j",
    jmeterLogPath,
    `-Jhost=${parsedUrl.hostname}`,
    `-Jport=${parsedUrl.port || (parsedUrl.protocol === "https:" ? "443" : "80")}`,
    `-Jprotocol=${parsedUrl.protocol.replace(/:$/, "")}`,
    `-Jthreads=${jmeterVus}`,
    `-Jrampup=${jmeterRampUp}`,
    `-Jduration=${jmeterMaxSec}`,
    `-JthinkTimeMs=${jmeterThinkMs}`,
  ];
  const jmeterProc = spawn(jmeterBin, jmeterArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let jmeterStdout = "";
  let jmeterStderr = "";
  jmeterProc.stdout.on("data", (d) => {
    jmeterStdout += d.toString();
  });
  jmeterProc.stderr.on("data", (d) => {
    jmeterStderr += d.toString();
  });

  let browserExitCode = 0;
  try {
    // Wait for JMeter ramp-up so background load is active before browser measurement
    const warmupWaitMs = Math.max(jmeterRampUp * 1000, 3000);
    console.log(`  JMeter 램프업 대기 (${(warmupWaitMs / 1000).toFixed(1)}초)...`);
    await sleep(warmupWaitMs);
    if (jmeterProc.exitCode !== null) {
      throw new Error(
        `JMeter exited prematurely (code ${jmeterProc.exitCode}): ${jmeterStderr || jmeterStdout}`,
      );
    }

    // 5. Run Playwright browser measurement concurrently under JMeter load
    stage = "browser-under-jmeter-load";
    console.log(
      `\n[3/4] Playwright 브라우저 화면·기능 완료 측정 실행 (JMeter 동시 ${jmeterVus}명 부하 유지 중)`,
    );
    browserExitCode = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          path.join(__dirname, "measure-platform_2026.cjs"),
          "--base-url",
          base,
          "--vus",
          browserVus,
          "--repeats",
          String(repeats),
          "--target-ms",
          String(targetMs),
          "--output",
          browserOutputDir,
          ...(networkProfile !== "none"
            ? ["--network", networkProfile]
            : []),
          ...(excludeScenarios
            ? ["--exclude-scenarios", excludeScenarios]
            : []),
        ],
        { stdio: "inherit" },
      );
      child.on("error", reject);
      child.on("exit", (code) => resolve(code ?? 1));
    });
  } finally {
    stage = "stopping-jmeter";
    console.log("\n[4/4] JMeter 부하 종료 및 통합 보고서 생성");
    await stopJMeter(jmeterProc, jmeterBin);
    clearInterval(monitorTimer);
  }

  if (!fs.existsSync(jtlPath)) {
    throw new Error("JMeter JTL output was not created: " + jtlPath);
  }

  // Generate official JMeter HTML Dashboard
  const dashboardGen = runCmd(
    jmeterBin,
    ["-g", jtlPath, "-o", jmeterDashboardDir],
    60000,
  );
  const jmeterParsed = parseJtlCsv(fs.readFileSync(jtlPath, "utf8"), targetMs);
  const browserReportPath = path.join(browserOutputDir, "report.json");
  if (!fs.existsSync(browserReportPath)) {
    throw new Error("Browser report.json missing (exit code " + browserExitCode + ")");
  }
  const browserReport = JSON.parse(fs.readFileSync(browserReportPath, "utf8"));
  const gpuAfter = gpuSnapshot();
  const finishedAt = new Date().toISOString();

  const sameHost =
    Object.values(os.networkInterfaces())
      .flat()
      .some((n) => n && n.address === parsedUrl.hostname) ||
    ["localhost", "127.0.0.1"].includes(parsedUrl.hostname);

  const kpiReport = {
    startedAt,
    finishedAt,
    base,
    targetMs,
    config: {
      jmeterVus,
      jmeterRampUp,
      jmeterThinkMs,
      browserVus,
      repeats,
      networkProfile,
    },
    environment: {
      hostname: os.hostname(),
      cpuModel: os.cpus()[0]?.model,
      cpuCount: os.cpus().length,
      memoryGB: Number((os.totalmem() / 1024 ** 3).toFixed(2)),
      sameHost,
      jmeterBin,
      jmeterDashboardGenerated: typeof dashboardGen === "string",
    },
    services,
    healthChecks,
    gpuBefore,
    gpuAfter,
    jmeter: jmeterParsed,
    browser: {
      groups: browserReport.groups,
      exitCode: browserExitCode,
    },
    monitor,
  };

  fs.writeFileSync(
    path.join(output, "kpi-report.json"),
    JSON.stringify(kpiReport, null, 2),
  );
  fs.writeFileSync(
    path.join(output, "server-monitor.json"),
    JSON.stringify(monitor, null, 2),
  );

  // JMeter summary CSV
  const jmeterCsv = [
    "label,attempts,successes,failures,error_rate,mean_seconds,p50_seconds,p95_seconds,max_seconds,rps,target_met",
    ...jmeterParsed.endpoints.map((e) =>
      [
        `"${e.label.replaceAll('"', '""')}"`,
        e.attempts,
        e.successes,
        e.failures,
        e.errorRate.toFixed(4),
        e.meanMs == null ? "" : (e.meanMs / 1000).toFixed(3),
        e.p50Ms == null ? "" : (e.p50Ms / 1000).toFixed(3),
        e.p95Ms == null ? "" : (e.p95Ms / 1000).toFixed(3),
        e.maxMs == null ? "" : (e.maxMs / 1000).toFixed(3),
        e.rps.toFixed(2),
        e.targetMet,
      ].join(","),
    ),
  ];
  fs.writeFileSync(
    path.join(output, "jmeter-summary.csv"),
    "\uFEFF" + jmeterCsv.join("\n") + "\n",
  );

  writeKpiHtml(kpiReport);

  // Print concise final summary
  console.log("\n=== 최종 KPI 응답 지연 요약 ===");
  console.log(
    `[JMeter 동시 ${jmeterVus}명] 표본 ${jmeterParsed.overall.successes}/${jmeterParsed.overall.attempts} · 평균 ${
      jmeterParsed.overall.meanMs == null
        ? "—"
        : (jmeterParsed.overall.meanMs / 1000).toFixed(3) + "초"
    } · p95 ${
      jmeterParsed.overall.p95Ms == null
        ? "—"
        : (jmeterParsed.overall.p95Ms / 1000).toFixed(3) + "초"
    } · ${jmeterParsed.rps.toFixed(1)} req/s`,
  );
  for (const g of browserReport.groups) {
    const a = g.itemAverages.all;
    console.log(
      `[브라우저 동시 ${g.concurrency}명 (JMeter 부하 중)] 전체 항목 평균 ${
        a.meanMs == null ? "—" : (a.meanMs / 1000).toFixed(3) + "초"
      } (화면 ${(g.itemAverages.pages.meanMs / 1000).toFixed(3)}초 / 기능 ${(g.itemAverages.functions.meanMs / 1000).toFixed(3)}초) · p95 ${(g.overall.p95Ms / 1000).toFixed(3)}초`,
    );
  }
  console.log(`\n결과 폴더: ${output}`);
  console.log(`  - 통합 보고서: ${path.join(output, "kpi-report.html")}`);
  console.log(`  - JMeter 대시보드: ${path.join(jmeterDashboardDir, "index.html")}`);
  console.log(`  - 브라우저 상세표: ${path.join(browserOutputDir, "report.html")}`);

  const allMet =
    jmeterParsed.overall.targetMet &&
    browserReport.groups.every((g) => g.itemAverages.all.targetMet);
  if (!allMet) process.exitCode = 2;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
