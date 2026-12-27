// 노래 만들기 흐름을 가짜 데모로 돌려 보는 시험. 바깥 서비스는 부르지 않는다.
//   node --test test/
// 주소·토큰·가사는 모두 가짜다.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = "http://app.test";
const TOKEN = "hf_FAKE_TOKEN_FOR_TEST";
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json" };

// vendor/gradio-client.js 자리에 끼우는 가짜. window.__fakeEvents 를 그대로 흘려보낸다.
const FAKE_CLIENT = `
export const Client = { async connect() { return {
  async view_api() { return { named_endpoints: { "/generate": {
    parameters: [{ parameter_name: "lyrics", label: "Lyrics", type: { type: "string" }, component: "Textbox" }, ...(window.__fakeParams || [])],
    returns: [{ component: "Audio" }] } } }; },
  async *submit(endpoint, payload) {
    (window.__fakePayloads ||= []).push(payload);
    const n = window.__fakeCalls = (window.__fakeCalls || 0) + 1;
    const evs = Array.isArray(window.__fakeEvents[0]) ? window.__fakeEvents[n - 1] || [] : window.__fakeEvents; // 호출마다 다른 답도 줄 수 있다
    for (const ev of evs) yield ev;
  },
}; } };`;

let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function run({ events, lyrics, params = [] }) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const seen = [];   // 앱 밖으로 나간 요청
  const logs = [];   // 콘솔에 남은 글
  page.on("console", (m) => logs.push(m.text()));
  await ctx.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== APP) {
      seen.push({ url: req.url(), authorization: (await req.allHeaders()).authorization ?? null });
      return route.fulfill({ status: 200, contentType: "audio/mpeg", body: "fake-audio",
        headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" } });
    }
    if (url.pathname === "/vendor/gradio-client.js") return route.fulfill({ contentType: "text/javascript", body: FAKE_CLIENT });
    const file = url.pathname === "/" ? "/index.html" : url.pathname;
    try {
      return route.fulfill({ contentType: TYPES[path.extname(file)] || "application/octet-stream", body: await readFile(path.join(ROOT, file)) });
    } catch { return route.fulfill({ status: 404, body: "" }); }
  });
  await page.addInitScript(({ events, lyrics, token, params }) => {
    window.__fakeEvents = events;
    window.__fakeParams = params;
    localStorage.setItem("fs.token", JSON.stringify(token));
    localStorage.setItem("fs.draft", JSON.stringify({ lyrics, style: "warm, acoustic folk", styleEdited: true }));
  }, { events, lyrics, token: TOKEN, params });
  await page.goto(APP + "/");
  await page.evaluate(() => document.querySelector("#b-generate").click());
  await page.waitForFunction(() => /ok|err/.test(document.querySelector("#gen-status").className));
  const status = await page.locator("#gen-status").textContent();
  const kind = await page.locator("#gen-status").getAttribute("class");
  const calls = await page.evaluate(() => window.__fakeCalls || 0);
  const payloads = await page.evaluate(() => window.__fakePayloads || []);
  await ctx.close();
  // 프리플라이트(OPTIONS)는 빼고 실제 요청만 본다.
  return { status, kind, logs, seen, calls, payloads };
}

const audioEvent = (url) => [{ type: "data", data: [{ url, path: "/tmp/a.mp3" }] }];
const LYRICS = "[verse]\n가짜 이름과  바닷가를 걸었네\n\n[chorus]\n시험용 노랫말 라라라";

test("S1: 다른 호스트의 음악 주소에는 토큰을 붙이지 않는다", async () => {
  const { seen, kind } = await run({ events: audioEvent("https://files.other-host.example/out/a.mp3"), lyrics: LYRICS });
  const gets = seen.filter((r) => r.url.includes("other-host.example"));
  assert.ok(gets.length > 0, "음악 파일 요청이 나가야 한다");
  for (const r of gets) assert.equal(r.authorization, null, "바깥 호스트로 Authorization 이 나갔다");
  assert.match(kind, /ok/, "토큰 없이 받은 파일로도 완성되어야 한다");
});

test("S1: http 주소나 hf.space 를 흉내 낸 호스트에도 붙이지 않는다", async () => {
  for (const url of ["http://fake-space.hf.space/file=a.mp3", "https://hf.space.other-host.example/a.mp3", "https://nothf.space/a.mp3", "https://huggingface.co.other-host.example/a.mp3"]) {
    const { seen } = await run({ events: audioEvent(url), lyrics: LYRICS });
    assert.ok(seen.length > 0, url);
    for (const r of seen) assert.equal(r.authorization, null, url);
  }
});

test("S1: Space(*.hf.space, huggingface.co) 주소에는 토큰을 붙인다", async () => {
  for (const url of ["https://fake-owner-fake-space.hf.space/file=/tmp/a.mp3", "https://huggingface.co/fake/a.mp3"]) {
    const { seen } = await run({ events: audioEvent(url), lyrics: LYRICS });
    assert.ok(seen.some((r) => r.authorization === "Bearer " + TOKEN), url);
  }
});

test("S2: 데모가 되돌려준 여러 줄 가사·스타일은 오류 문구와 콘솔에 나오지 않는다", async () => {
  const flat = LYRICS.replace(/\s+/g, " ").trim(); // 데모의 답을 모을 때 줄바꿈·공백이 한 칸으로 합쳐진다
  const events = [{ type: "data", data: [flat, "warm,  acoustic\nfolk", "Generation failed: out of memory", { __type__: "update", value: LYRICS }] }];
  const { status, kind, logs } = await run({ events, lyrics: "제목: 가짜 제목\n" + LYRICS });
  assert.match(kind, /err/);
  assert.match(status, /Generation failed: out of memory/, "데모의 안내 문구는 남아야 한다");
  for (const out of [status, logs.join("\n")]) {
    assert.doesNotMatch(out, /가짜 이름|시험용 노랫말/, "가사가 새어 나갔다");
    assert.doesNotMatch(out, /acoustic folk/, "스타일이 새어 나갔다");
  }
});

const errorEvent = (message) => [{ type: "status", stage: "error", message }];
const OK_URL = "https://fake-owner-fake-space.hf.space/file=/tmp/a.mp3";

test("A1: 데모가 오류로 끝나면 한 번 다시 해 본다", async () => {
  const { kind, calls } = await run({ events: [errorEvent("CUDA device-side assert"), audioEvent(OK_URL)], lyrics: LYRICS });
  assert.equal(calls, 2);
  assert.match(kind, /ok/);
});

test("A1: 두 번 다 오류면 두 번에서 멈추고 데모의 오류를 보여 준다", async () => {
  const { kind, status, calls } = await run({ events: [errorEvent("first failure"), errorEvent("second failure")], lyrics: LYRICS });
  assert.equal(calls, 2);
  assert.match(kind, /err/);
  assert.match(status, /second failure/);
});

test("A1: 사용량 오류면 다시 하지 않는다", async () => {
  const { kind, status, calls } = await run({ events: [errorEvent("You have exceeded your GPU quota"), audioEvent(OK_URL)], lyrics: LYRICS });
  assert.equal(calls, 1);
  assert.match(kind, /err/);
  assert.match(status, /무료 사용량/);
});

test("A2: 기본값 없는 칸은 종류에 맞게 채우고 null 은 파일·오디오 칸에만 넣는다", async () => {
  const params = [
    { parameter_name: "ref_audio", label: "Reference Audio", type: {}, component: "Audio" },
    { parameter_name: "src_file", label: "Source", type: {}, component: "File" },
    { parameter_name: "steps", label: "Steps", type: { type: "integer", minimum: 4 }, component: "Slider" },
    { parameter_name: "scale", label: "Scale", type: { type: "number" }, component: "Number" },
    { parameter_name: "use_x", label: "Use X", type: { type: "boolean" }, component: "Checkbox" },
    { parameter_name: "fmt", label: "Format", type: { type: "string", enum: ["mp3", "wav"] }, component: "Dropdown" },
    { parameter_name: "note", label: "Note", type: { type: "string" }, component: "Textbox" },
    { parameter_name: "seed", label: "Seed", type: { type: "number" }, component: "Number", parameter_has_default: true, parameter_default: 7 },
  ];
  const { payloads } = await run({ events: audioEvent(OK_URL), lyrics: LYRICS, params });
  const { lyrics, ...rest } = payloads[0];
  assert.deepEqual(rest, { ref_audio: null, src_file: null, steps: 4, scale: 0, use_x: false, fmt: "mp3", note: "" });
});
