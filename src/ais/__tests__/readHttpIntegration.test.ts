import http from "node:http";
import { afterAll,beforeAll,describe,expect,it } from "vitest";
import { extractReadableText } from "../htmlAndChunk";



describe("READ extraction and HTTP status (loopback fixture)", () => {
  let server: http.Server;
  let baseUrl = "";

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/ok-page") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end("<html><body><main><h1>Spec</h1><p>Pin laptop mẫu Z đạt dung lượng 80Wh.</p></main></body></html>");
        return;
      }
      if (req.url === "/forbidden-page") {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("bind failed");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  it("retains actual loopback extraction and HTTP failure distinction", async () => {
    const page = await fetch(`${baseUrl}/ok-page`);
    expect(page.status).toBe(200);
    expect(extractReadableText(await page.text())).toContain("80Wh");
    const denied = await fetch(`${baseUrl}/forbidden-page`);
    expect(denied.status).toBe(403);
  });
});
