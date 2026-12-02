#!/usr/bin/env node
/**
 * End-to-end checks for the library.
 *
 *   node scripts/e2e.mjs            MCP server (stdio) + the GitHub Pages site in docs/ (site part needs Playwright)
 *   node scripts/e2e.mjs --mcp      MCP only (no browser; this is what CI runs)
 *   node scripts/e2e.mjs --remote=https://nunnaconsulting.com/NAIC/NAIL/mcp/   also check a remote HTTP endpoint (read-only calls)
 *
 * Exit code 1 if anything fails. Zero dependencies apart from Playwright for the site part.
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MCP_ONLY = process.argv.includes("--mcp");
const REMOTE = (process.argv.find((a) => a.startsWith("--remote=")) || "").slice(9);
const results = [];
const log = (ok, name, info = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${info ? "  - " + info : ""}`); };
const check = async (name, fn) => { try { const r = await fn(); log(r !== false, name, typeof r === "string" ? r : ""); } catch (e) { log(false, name, String(e.message || e).split("\n")[0].slice(0, 200)); } };

// ---------------------------------------------------------------- MCP over stdio (the local server, write tools included)
function stdioClient() {
  const p = spawn(process.execPath, [join(ROOT, "mcp", "server.mjs")], { env: { ...process.env, NAIL_NO_PULL: "1" }, stdio: ["pipe", "pipe", "ignore"] });
  let buf = "", id = 0; const wait = {};
  p.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(l); wait[m.id]?.(m); } catch {} } });
  const call = (method, params) => new Promise((res, rej) => { const n = ++id; wait[n] = res; p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); setTimeout(() => rej(new Error("timeout " + method)), 20000); });
  return { call, close: () => p.kill() };
}
function httpClient(url) {
  let id = 0;
  return { call: async (method, params) => (await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) })).json(), close() {} };
}
async function mcpSuite(label, c, { writeTools }) {
  const tool = async (name, args) => { const m = await c.call("tools/call", { name, arguments: args }); const t = m.result?.content?.[0]?.text; let data = null; try { data = JSON.parse(t); } catch {} return { m, data, isError: !!m.result?.isError || !!m.error }; };
  await check(`${label}: initialize`, async () => (await c.call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } })).result?.serverInfo?.name ? true : false);
  const names = ((await c.call("tools/list", {})).result?.tools || []).map((t) => t.name);
  await check(`${label}: tools/list`, async () => {
    const want = ["library_info", "search", "browse", "get_item", "why", "categories", "search_apis", "recent"];
    const miss = want.filter((w) => !names.includes(w)); if (miss.length) throw new Error("missing " + miss);
    if (!writeTools && names.some((n) => /add_items|sync_library/.test(n))) throw new Error("write tools exposed");
    return names.join(",");
  });
  await check(`${label}: library_info`, async () => { const r = await tool("library_info", {}); return r.data?.total > 1000 ? `${r.data.total} items` : false; });
  await check(`${label}: search + verdict filter`, async () => { const r = await tool("search", { query: "video", verdict: "adopt", limit: 5 }); return r.data.results.length > 0 && r.data.results.every((x) => x.verdict === "adopt"); });
  await check(`${label}: search ranks recommended first`, async () => { const r = await tool("search", { query: "tts", limit: 5 }); return ["adopt", "have", "trial"].includes(r.data.results[0]?.verdict) ? r.data.results[0].name : false; });
  await check(`${label}: why (known)`, async () => { const r = await tool("why", { name: "freerouting" }); return r.data?.[0]?.verdict === "adopt"; });
  await check(`${label}: why (unknown) is not an error`, async () => { const r = await tool("why", { name: "zzz-not-a-tool" }); return !r.isError && r.data?.found === false; });
  await check(`${label}: get_item`, async () => (await tool("get_item", { id: "tool-freerouting" })).data?.id === "tool-freerouting");
  await check(`${label}: get_item bad id is a tool error`, async () => (await tool("get_item", { id: "nope-nope" })).isError);
  await check(`${label}: browse`, async () => { const r = await tool("browse", { collection: "mcp-servers", limit: 3 }); return r.data?.results?.length === 3; });
  await check(`${label}: categories`, async () => (await tool("categories", { collection: "skills" })).data?.[0]?.count > 0);
  await check(`${label}: search_apis noKey`, async () => (await tool("search_apis", { query: "weather", noKey: true, limit: 3 })).data?.results?.length > 0);
  await check(`${label}: recent`, async () => (await tool("recent", { since: "2026-11-01", limit: 3 })).data?.results?.length > 0);
  if (names.includes("graphql")) await check(`${label}: graphql stats`, async () => (await tool("graphql", { query: "{ stats { total } }" })).data?.data?.stats?.total > 1000);
}

// ---------------------------------------------------------------- GitHub Pages site (docs/)
function serveDocs() {
  const DOCS = join(ROOT, "docs");
  const T = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css", ".png": "image/png", ".jpg": "image/jpeg", ".mp4": "video/mp4", ".webm": "video/webm", ".svg": "image/svg+xml" };
  const s = createServer((q, r) => {
    let f = join(DOCS, decodeURIComponent(new URL(q.url, "http://x").pathname));
    if (existsSync(f) && statSync(f).isDirectory()) f = join(f, "index.html");
    if (!f.startsWith(DOCS) || !existsSync(f)) { r.statusCode = 404; return r.end("not found"); }
    r.setHeader("content-type", T[extname(f)] || "application/octet-stream"); r.end(readFileSync(f));
  });
  return new Promise((res) => s.listen(0, () => res(s)));
}
async function siteSuite() {
  const require = createRequire(import.meta.url);
  let pw; try { pw = require("playwright"); } catch { console.log("SKIP  site tests: Playwright not installed"); return; }
  const srv = await serveDocs(); const BASE = `http://localhost:${srv.address().port}/`;
  const b = await pw.chromium.launch();
  for (const w of [390, 1440]) {
    const p = await (await b.newContext({ viewport: { width: w, height: 900 } })).newPage(); const errs = [];
    p.on("pageerror", (e) => errs.push(e.message)); p.on("response", (r) => r.status() >= 400 && !/favicon/.test(r.url()) && errs.push(r.status() + " " + r.url()));
    await p.goto(BASE, { waitUntil: "networkidle" }); await p.waitForTimeout(1200);
    await check(`site @${w}: loads with no errors or overflow`, async () => { const ov = await p.evaluate(() => document.documentElement.scrollWidth - innerWidth); if (errs.length) throw new Error(errs.slice(0, 2).join(" | ")); return ov <= 1; });
    await check(`site @${w}: explorer lists items`, async () => { const n = await p.$$eval("#results .card, #results article, #results [data-id]", (x) => x.length); return n > 0 ? `${n} cards` : false; });
    await check(`site @${w}: use-case atlas includes Hardware & Devices`, async () => (await p.textContent("#atlas")).includes("Hardware & Devices"));
    await check(`site @${w}: Connect section has the MCP URL, image and video`, async () => {
      const t = await p.textContent("#connect"); await p.locator("#connect").scrollIntoViewIfNeeded(); await p.waitForTimeout(1500);
      const media = await p.evaluate(() => ({ img: [...document.querySelectorAll("#connect img")].every((i) => i.complete && i.naturalWidth > 0), vid: [...document.querySelectorAll("#connect video")].map((v) => v.readyState) }));
      return t.includes("https://nunnaconsulting.com/NAIC/NAIL/mcp/") && t.includes("--scope user") && media.img && media.vid.every((r) => r >= 2);
    });
    await check(`site @${w}: search box filters`, async () => { const box = await p.$("#q"); if (!box) return "no #q box"; await box.fill("kokoro"); await p.waitForTimeout(600); return /kokoro/i.test(await p.textContent("#results")); });
    await p.context().close();
  }
  await b.close(); srv.close();
}

// ---------------------------------------------------------------- main
const local = stdioClient();
try { await mcpSuite("mcp stdio", local, { writeTools: true }); } finally { local.close(); }
if (REMOTE) await mcpSuite("mcp remote", httpClient(REMOTE), { writeTools: false });
if (!MCP_ONLY) await siteSuite();
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed${failed ? `, ${failed} failed` : ""}`);
process.exit(failed ? 1 : 0);
