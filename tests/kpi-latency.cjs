const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  buildJmxPlan,
  parseCsvLine,
  parseJtlCsv,
} = require("../scripts/performance/jmeter.cjs");

test("buildJmxPlan generates valid JMeter 5.6.3 XML with escaped labels and endpoints", () => {
  const xml = buildJmxPlan({
    baseUrl: "http://121.126.210.3:8082",
    endpoints: [
      { name: "Page: 워크스페이스 & 목록", path: "/ko/workspaces" },
      { name: "API: 데이터셋", path: "/api/datasets?current=true&limit=10" },
    ],
    threads: 10,
    rampUpSec: 5,
    durationSec: 120,
    thinkTimeMs: 200,
  });
  assert(xml.includes('jmeter="5.6.3"'));
  assert(xml.includes("${__P(host,121.126.210.3)}"));
  assert(xml.includes("${__P(port,8082)}"));
  assert(xml.includes("${__P(threads,10)}"));
  assert(xml.includes("Page: 워크스페이스 &amp; 목록"));
  assert(xml.includes("/api/datasets?current=true&amp;limit=10"));
});

test("parseCsvLine handles quoted fields with embedded commas and quotes", () => {
  const cols = parseCsvLine('1700000000000,125,"Page: A, B ""v1""",200,OK,true');
  assert.deepEqual(cols, [
    "1700000000000",
    "125",
    'Page: A, B "v1"',
    "200",
    "OK",
    "true",
  ]);
});

test("parseJtlCsv computes per-endpoint and overall stats including failures", () => {
  const jtl = [
    "timeStamp,elapsed,label,responseCode,responseMessage,threadName,dataType,success,failureMessage,bytes,sentBytes,grpThreads,allThreads,URL,Latency,IdleTime,Connect",
    "1000,100,API: health,200,OK,TG 1-1,text,true,,512,120,1,1,http://x/api/health,95,0,5",
    "1500,200,API: health,200,OK,TG 1-1,text,true,,512,120,1,1,http://x/api/health,190,0,5",
    "2000,300,Page: workspaces,200,OK,TG 1-2,text,true,,4096,120,2,2,http://x/ko/workspaces,250,0,5",
    "2500,500,Page: workspaces,500,Error,TG 1-2,text,false,Expected 200,256,120,2,2,http://x/ko/workspaces,490,0,5",
  ].join("\n");

  const parsed = parseJtlCsv(jtl, 2500);
  assert.equal(parsed.overall.attempts, 4);
  assert.equal(parsed.overall.successes, 3);
  assert.equal(parsed.overall.failures, 1);
  assert.equal(parsed.overall.errorRate, 0.25);
  assert.equal(parsed.overall.meanMs, 200);
  assert.equal(parsed.overall.p95Ms, 300);
  assert.equal(parsed.overall.targetMet, false); // failure present -> not met
  assert.equal(parsed.elapsedSeconds, 2); // (2500+500 - 1000) / 1000
  assert.equal(parsed.rps, 2);

  const health = parsed.endpoints.find((e) => e.label === "API: health");
  assert.equal(health.meanMs, 150);
  assert.equal(health.targetMet, true);

  const ws = parsed.endpoints.find((e) => e.label === "Page: workspaces");
  assert.equal(ws.failures, 1);
  assert.equal(ws.targetMet, false);
});
