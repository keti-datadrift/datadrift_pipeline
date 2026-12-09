const fs = require("node:fs");
const path = require("node:path");

function escapeXml(text) {
  return String(text).replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[
        ch
      ],
  );
}

function buildSamplerXml({ name, method = "GET", path: reqPath }) {
  return `        <HTTPSamplerProxy guiclass="HttpTestSampleGui" testclass="HTTPSamplerProxy" testname="${escapeXml(name)}" enabled="true">
          <stringProp name="HTTPSampler.path">${escapeXml(reqPath)}</stringProp>
          <boolProp name="HTTPSampler.follow_redirects">true</boolProp>
          <stringProp name="HTTPSampler.method">${escapeXml(method)}</stringProp>
          <boolProp name="HTTPSampler.use_keepalive">true</boolProp>
          <boolProp name="HTTPSampler.postBodyRaw">false</boolProp>
          <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables">
            <collectionProp name="Arguments.arguments"/>
          </elementProp>
        </HTTPSamplerProxy>
        <hashTree>
          <ResponseAssertion guiclass="AssertionGui" testclass="ResponseAssertion" testname="HTTP 200 Assertion" enabled="true">
            <collectionProp name="Asserion.test_strings">
              <stringProp name="49586">200</stringProp>
            </collectionProp>
            <stringProp name="Assertion.custom_message">Expected HTTP 200 for ${escapeXml(reqPath)}</stringProp>
            <stringProp name="Assertion.test_field">Assertion.response_code</stringProp>
            <boolProp name="Assertion.assume_success">false</boolProp>
            <intProp name="Assertion.test_type">8</intProp>
          </ResponseAssertion>
          <hashTree/>
        </hashTree>`;
}

function buildJmxPlan({
  baseUrl,
  endpoints,
  threads = 10,
  rampUpSec = 5,
  durationSec = 180,
  thinkTimeMs = 250,
  connectTimeoutMs = 10000,
  responseTimeoutMs = 30000,
}) {
  const parsed = new URL(baseUrl);
  const protocol = parsed.protocol.replace(/:$/, "");
  const host = parsed.hostname;
  const port = parsed.port || (protocol === "https" ? "443" : "80");
  const samplersXml = endpoints.map(buildSamplerXml).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<jmeterTestPlan version="1.2" properties="5.0" jmeter="5.6.3">
  <hashTree>
    <TestPlan guiclass="TestPlanGui" testclass="TestPlan" testname="DataDrift Platform KPI Load Plan" enabled="true">
      <boolProp name="TestPlan.functional_mode">false</boolProp>
      <boolProp name="TestPlan.tearDown_on_shutdown">true</boolProp>
      <boolProp name="TestPlan.serialize_threadgroups">false</boolProp>
      <elementProp name="TestPlan.user_defined_variables" elementType="Arguments" guiclass="ArgumentsPanel" testclass="Arguments" testname="User Defined Variables">
        <collectionProp name="Arguments.arguments"/>
      </elementProp>
    </TestPlan>
    <hashTree>
      <ConfigTestElement guiclass="HttpDefaultsGui" testclass="ConfigTestElement" testname="HTTP Request Defaults" enabled="true">
        <stringProp name="HTTPSampler.domain">\${__P(host,${escapeXml(host)})}</stringProp>
        <stringProp name="HTTPSampler.port">\${__P(port,${escapeXml(port)})}</stringProp>
        <stringProp name="HTTPSampler.protocol">\${__P(protocol,${escapeXml(protocol)})}</stringProp>
        <stringProp name="HTTPSampler.connect_timeout">${connectTimeoutMs}</stringProp>
        <stringProp name="HTTPSampler.response_timeout">${responseTimeoutMs}</stringProp>
        <elementProp name="HTTPsampler.Arguments" elementType="Arguments" guiclass="HTTPArgumentsPanel" testclass="Arguments" testname="User Defined Variables">
          <collectionProp name="Arguments.arguments"/>
        </elementProp>
        <stringProp name="HTTPSampler.implementation">HttpClient4</stringProp>
      </ConfigTestElement>
      <hashTree/>
      <HeaderManager guiclass="HeaderPanel" testclass="HeaderManager" testname="HTTP Header Manager" enabled="true">
        <collectionProp name="HeaderManager.headers">
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">Accept</stringProp>
            <stringProp name="Header.value">text/html,application/json;q=0.9,*/*;q=0.8</stringProp>
          </elementProp>
          <elementProp name="" elementType="Header">
            <stringProp name="Header.name">Accept-Language</stringProp>
            <stringProp name="Header.value">ko-KR,ko;q=0.9</stringProp>
          </elementProp>
        </collectionProp>
      </HeaderManager>
      <hashTree/>
      <ThreadGroup guiclass="ThreadGroupGui" testclass="ThreadGroup" testname="Platform Concurrent Users" enabled="true">
        <stringProp name="ThreadGroup.on_sample_error">continue</stringProp>
        <elementProp name="ThreadGroup.main_controller" elementType="LoopController" guiclass="LoopControlPanel" testclass="LoopController" testname="Loop Controller" enabled="true">
          <intProp name="LoopController.loops">-1</intProp>
          <boolProp name="LoopController.continue_forever">false</boolProp>
        </elementProp>
        <stringProp name="ThreadGroup.num_threads">\${__P(threads,${threads})}</stringProp>
        <stringProp name="ThreadGroup.ramp_time">\${__P(rampup,${rampUpSec})}</stringProp>
        <boolProp name="ThreadGroup.scheduler">true</boolProp>
        <stringProp name="ThreadGroup.duration">\${__P(duration,${durationSec})}</stringProp>
        <stringProp name="ThreadGroup.delay">0</stringProp>
        <boolProp name="ThreadGroup.same_user_on_next_iteration">true</boolProp>
      </ThreadGroup>
      <hashTree>
        <ConstantTimer guiclass="ConstantTimerGui" testclass="ConstantTimer" testname="Think Time" enabled="true">
          <stringProp name="ConstantTimer.delay">\${__P(thinkTimeMs,${thinkTimeMs})}</stringProp>
        </ConstantTimer>
        <hashTree/>
${samplersXml}
      </hashTree>
    </hashTree>
  </hashTree>
</jmeterTestPlan>
`;
}

function parseCsvLine(line) {
  const fields = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

function summarizeValues(values, attempts, targetMs) {
  const sorted = [...values].sort((a, b) => a - b);
  const successes = sorted.length;
  const failures = attempts - successes;
  const meanMs = successes
    ? sorted.reduce((acc, v) => acc + v, 0) / successes
    : null;
  return {
    attempts,
    successes,
    failures,
    errorRate: attempts ? failures / attempts : 0,
    meanMs,
    p50Ms: successes ? sorted[Math.ceil(successes * 0.5) - 1] : null,
    p95Ms: successes ? sorted[Math.ceil(successes * 0.95) - 1] : null,
    maxMs: successes ? sorted.at(-1) : null,
    overTarget: sorted.filter((v) => v > targetMs).length,
    targetMet: successes > 0 && failures === 0 && meanMs <= targetMs,
  };
}

function parseJtlCsv(csvText, targetMs = 2500) {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    return {
      overall: summarizeValues([], 0, targetMs),
      elapsedSeconds: 0,
      rps: 0,
      endpoints: [],
    };
  }
  const headers = parseCsvLine(lines[0]);
  const idx = Object.fromEntries(headers.map((h, i) => [h, i]));
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    const timeStamp = Number(cols[idx.timeStamp]);
    const elapsed = Number(cols[idx.elapsed]);
    const label = cols[idx.label] || "unknown";
    const success = cols[idx.success] === "true";
    const responseCode = cols[idx.responseCode] || "";
    const bytes = Number(cols[idx.bytes] || 0);
    if (!Number.isFinite(timeStamp) || !Number.isFinite(elapsed)) continue;
    rows.push({ timeStamp, elapsed, label, success, responseCode, bytes });
  }
  if (!rows.length) {
    return {
      overall: summarizeValues([], 0, targetMs),
      elapsedSeconds: 0,
      rps: 0,
      endpoints: [],
    };
  }
  const minStart = Math.min(...rows.map((r) => r.timeStamp));
  const maxEnd = Math.max(...rows.map((r) => r.timeStamp + r.elapsed));
  const elapsedSeconds = Math.max((maxEnd - minStart) / 1000, 0.001);
  const byLabel = new Map();
  for (const r of rows) {
    if (!byLabel.has(r.label)) byLabel.set(r.label, []);
    byLabel.get(r.label).push(r);
  }
  const endpoints = [...byLabel.entries()].map(([label, items]) => {
    const okValues = items.filter((r) => r.success).map((r) => r.elapsed);
    const totalBytes = items.reduce((acc, r) => acc + r.bytes, 0);
    return {
      label,
      ...summarizeValues(okValues, items.length, targetMs),
      rps: items.length / elapsedSeconds,
      avgBytes: items.length ? totalBytes / items.length : 0,
    };
  });
  const allOk = rows.filter((r) => r.success).map((r) => r.elapsed);
  return {
    overall: summarizeValues(allOk, rows.length, targetMs),
    elapsedSeconds,
    rps: rows.length / elapsedSeconds,
    endpoints,
  };
}

function findJMeterBin(explicitPath, repoRoot) {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath))
      throw new Error("JMeter binary not found at: " + explicitPath);
    return explicitPath;
  }
  const toolsDir = path.join(repoRoot, ".runtime", "tools");
  if (fs.existsSync(toolsDir)) {
    const dirs = fs
      .readdirSync(toolsDir)
      .filter((d) => d.startsWith("apache-jmeter-"))
      .sort()
      .reverse();
    for (const d of dirs) {
      const candidate = path.join(toolsDir, d, "bin", "jmeter");
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return "jmeter";
}

module.exports = {
  buildJmxPlan,
  parseCsvLine,
  parseJtlCsv,
  findJMeterBin,
};
