// Isolated loopback fixture; no personal credentials or provider traffic.
// Run: node scripts/m62-desktop-fixture.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "central-hub-m62-"));
const counts = { total: 0, main: 0 };
fs.writeFileSync(path.join(root, "scenario.json"), JSON.stringify({ mainDelayMs: 0 }));
const server = http.createServer(async (req, res) => {
  let body = ""; for await (const chunk of req) body += chunk;
  const json = JSON.parse(body);
  const phase = "main";
  counts.total++; counts[phase]++; fs.writeFileSync(path.join(root, "counts.json"), JSON.stringify(counts));
  const scenario = JSON.parse(fs.readFileSync(path.join(root, "scenario.json"), "utf8"));
  const delay = scenario.mainDelayMs;
  if (delay) await new Promise((r) => setTimeout(r, delay));
  const text = JSON.stringify({ tasks: [{ id: "T1", objective: "Return fixture response", constraints: [], dependencies: [], specialistContributions: [], specialistDecisionBasis: "Baseline is sufficient for the fixture response.", evidenceNeeds: [] }], evaluations: [],
    nextStep: { action: "RESPOND", answer: "STANDALONE_LOOPBACK_OK", sourceIds: [], currentCheckSourceIds: [], complete: true } });
  const usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 };
  try {
    if (json.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: ${JSON.stringify({ choices: [], usage })}\n\ndata: [DONE]\n\n`);
    } else {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ model: "fixture", choices: [{ message: { content: text } }], usage }));
    }
  } catch { /* Client cancellation is expected; no user data or errors logged. */ }
});
server.listen(0, "127.0.0.1", () => {
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const profile = { id: "m62-loopback", name: "M62 Loopback", kind: "openai-compatible", baseUrl, model: "fixture", apiMode: "chat_completions",
    secretRef: "", supportsTemperature: false, supportsJsonMode: true, streaming: true,
    localBudget: { enabled: true, tokenBudget: 100, cycle: "manual", warnRemainingPercent: 20, hardBlockEnabled: false, blockRemainingPercent: 20 } };
  fs.writeFileSync(path.join(root, "settings.json"), JSON.stringify({ activeMainProfileId: profile.id, profiles: [profile],
    ais: { braveSecretRef: `test:m62:${crypto.randomUUID()}:brave`, timeBudgetSecs: 2 },
    fallback: { enabled: false, apiProfileId: null } }));
  console.log(JSON.stringify({ appDataDir: root, baseUrl }));
});
