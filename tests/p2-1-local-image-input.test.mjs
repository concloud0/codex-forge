import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  IMAGES_INPUT_SCHEMA, MAX_IMAGE_BYTES, buildTurnInputItems, resolveTurnImages, sanitizePromptImages,
} from "../src/image-input.mjs";
import { createJobStore, sanitizeJob } from "../src/job-store.mjs";
import { gitEnvironment } from "../src/codex-runtime.mjs";
import { offlineImageRuntime, png } from "./image-fixture.mjs";

// Decodable 1x1 fixtures, with no image library required by the tests.
const jpeg = Buffer.from(
  "/9j/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQH/" +
  "wAALCAABAAEBAREA/8QAJgABAAAAAAAAAAAAAAAAAAAAABABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwA//9k=", "base64");
const gif87 = Buffer.from("R0lGODdhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=", "base64");
const gif89 = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=", "base64");
const webp = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
const textItem = (text) => ({ type: "text", text, text_elements: [] });

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "turn-images-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const cwd = path.join(root, "repo");
  fs.mkdirSync(cwd);
  function write(name, bytes) {
    const file = path.resolve(cwd, name);
    fs.writeFileSync(file, bytes);
    return fs.realpathSync(file);
  }
  return { root, cwd, write };
}

test("images are optional and accept only trimmed paths or strict path/detail objects", () => {
  for (const images of [undefined, []]) {
    assert.deepEqual(resolveTurnImages(images), { turnImages: [], promptImages: [] });
  }
  assert.deepEqual(buildTurnInputItems("plain"), [textItem("plain")]);
  assert.deepEqual(IMAGES_INPUT_SCHEMA.parse([" a.png ", { path: " b.jpg " }]), ["a.png", { path: "b.jpg" }]);
  for (const bad of [null, "a.png", [""], [" "], [null], [{ path: " " }], [{ path: "a.png", detail: "x" }],
    [{ path: "a.png", type: "image" }], Array(9).fill("a.png")]) {
    assert.equal(IMAGES_INPUT_SCHEMA.safeParse(bad).success, false);
    assert.throws(() => resolveTurnImages(bad), /images/);
  }
});

test("PNG, JPEG, both GIF signatures and WebP support all four detail levels and external paths", (t) => {
  const { cwd, write } = fixture(t);
  const files = [
    ["screen.PNG", png], ["a.jpg", jpeg, "low"], ["b.JPEG", jpeg, "high"],
    ["old.gif", gif87, "auto"], ["new.gif", gif89, "original"], [path.resolve(cwd, "../outside.webp"), webp],
  ];
  const paths = files.map(([name, data]) => write(name, data));
  const input = files.map(([name, , detail]) => detail ? { path: name, detail } : name);
  const { turnImages, promptImages } = resolveTurnImages(input, { cwd });
  assert.deepEqual(turnImages, files.map(([, , detail], i) => ({ path: paths[i], ...(detail && { detail }) })));
  assert.deepEqual(promptImages, files.map(([name, data, detail]) => ({
    name: path.basename(name), sizeBytes: data.length, ...(detail && { detail }),
  })));
});

test("realpath collapses directory aliases and bounds long names only in history", (t) => {
  const { root, cwd, write } = fixture(t);
  const name = "a".repeat(125) + ".png";
  const file = write(name, png);
  const alias = path.join(root, "alias");
  fs.symlinkSync(cwd, alias, process.platform === "win32" ? "junction" : "dir");
  const { turnImages, promptImages } = resolveTurnImages([path.join(alias, name), file]);
  assert.deepEqual(turnImages, [{ path: file }]);
  assert.deepEqual(promptImages, [{ name: name.slice(0, 120), sizeBytes: png.length }]);
  assert.deepEqual(sanitizePromptImages(promptImages), promptImages);
});

test("canonical duplicates keep their order, upgrade detail and read only one 16-byte header per file", (t) => {
  const { cwd, write } = fixture(t);
  const first = write("first.png", png);
  fs.truncateSync(first, MAX_IMAGE_BYTES);
  const second = write("second.gif", gif89);
  const read = t.mock.method(fs, "readSync");
  const { turnImages, promptImages } = resolveTurnImages([
    "./first.png", second, { path: first, detail: "high" }, "first.png",
  ], { cwd });
  assert.deepEqual(turnImages, [{ path: first, detail: "high" }, { path: second }]);
  assert.deepEqual(promptImages, [
    { name: "first.png", sizeBytes: MAX_IMAGE_BYTES, detail: "high" }, { name: "second.gif", sizeBytes: gif89.length },
  ]);
  assert.deepEqual(read.mock.calls.map((call) => call.arguments.slice(2)), [[0, 16, 0], [0, 16, 0]]);
  assert.throws(() => resolveTurnImages([second], { maxBytes: 5 }), /5 字节/);
});

test("rejects mismatched and truncated signatures, including either half of WebP", (t) => {
  const { write } = fixture(t);
  for (const [name, bytes] of [
    ["fake.png", "private text"], ["short.png", png.subarray(0, 7)], ["fake.jpeg", png],
    ["short.jpg", jpeg.subarray(0, 2)], ["bad.gif", "GIF90a"], ["bad.webp", "RIFF1234WAVE"],
    ["missing.webp", "xxxx1234WEBP"],
  ]) {
    const file = write(name, bytes);
    assert.throws(() => resolveTurnImages([file]), /文件头/);
  }
});

test("archived images are bounded, path-safe and optional, even with malformed history", () => {
  const image = { name: "图.png", sizeBytes: 8, detail: "auto" };
  for (const field of [
    { name: "../x.png" }, { name: "C:\\user\\x.png" }, { name: "D:x.png" }, { name: "\0.png" },
    { name: "" }, { name: "a".repeat(121) }, { sizeBytes: 0 }, { sizeBytes: 1.5 }, { sizeBytes: "8" },
    { sizeBytes: MAX_IMAGE_BYTES + 1 }, { detail: "full" }, { path: "private" }, { bytes: "data" },
  ]) {
    assert.deepEqual(sanitizePromptImages([{ ...image, ...field }, image]), [image]);
  }
  assert.deepEqual(sanitizePromptImages(Array(9).fill(image)), Array(8).fill(image));
  const prompt = { text: "inspect", whipCount: 0, ts: new Date().toISOString() };
  const job = sanitizeJob({ jobId: "j", prompts: [
    prompt, { ...prompt, images: "bad" }, { ...prompt, images: [null, image] },
  ] });
  assert.deepEqual(job.prompts, [prompt, prompt, { ...prompt, images: [image] }]);
  const extended = { ...prompt, future: { enabled: true } };
  const invalid = { ...extended, images: [{ ...image, path: "private" }] };
  assert.deepEqual(sanitizeJob({ jobId: "j", prompts: [invalid] }).prompts, [extended]);
});

async function connectMcp(t, { root }) {
  const store = createJobStore({ dataDir: path.join(root, "data"), instanceId: "inst_" + process.pid + "_abcd" });
  store.saveCachedModels(store.loadCachedModels());
  store.recordRateLimitsFailure({ cooldownMs: 60_000 });
  const { env, requests } = offlineImageRuntime(root);
  const client = new Client({ name: "local-image-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../src/server.mjs", import.meta.url)), "--data-dir", store.DATA_DIR],
    env,
  }));
  assert.equal(client.getServerVersion().name, "codex-forge");
  const call = (name, args) => client.callTool({
    name, arguments: { session_id: "session", wait_seconds: 10, ...args },
  });
  return { store, call, requests };
}

test("MCP rejects invalid images before writing a job, a whip or a turn file", async (t) => {
  const files = fixture(t);
  const { cwd, write } = files;
  const valid = write("valid.png", png);
  fs.mkdirSync(path.join(cwd, "directory.png"));
  fs.truncateSync(write("large.png", png), MAX_IMAGE_BYTES + 1);
  write("fake.png", "private text");
  write("empty.png", "");
  write("vector.svg", png);
  write(".env", png);
  const { store, call, requests } = await connectMcp(t, files);
  store.updateJobs((jobs) => {
    jobs.push({ jobId: "j", sessionId: "session", threadId: "thread", cwd, status: "completed", whipCount: 2 });
    return [];
  });
  const before = fs.readFileSync(store.JOBS_FILE);
  for (const images of [
    ["missing.png"], ["directory.png"], ["empty.png"], ["large.png"], ["vector.svg"], [".env"],
    [valid, "fake.png"], ["x\0.png"], ["https://example.org/x.png"], Array(9).fill(valid),
    [{ path: valid, detail: "bad" }], [{ path: valid, unexpected: true }],
  ]) {
    for (const [name, args] of [["codex_dispatch", { cwd }], ["codex_whip", { job_id: "j" }]]) {
      const result = await call(name, { ...args, prompt: "inspect", images });
      assert.equal(result.isError, true, JSON.stringify({ name, images, result }));
      assert.match(result.content[0].text, /images/);
      assert.doesNotMatch(result.content[0].text, /private text|\n\s+at /);
      assert.deepEqual(fs.readFileSync(store.JOBS_FILE), before);
      if (fs.existsSync(store.TURNS_DIR)) assert.deepEqual(fs.readdirSync(store.TURNS_DIR), []);
    }
  }
  assert.deepEqual(requests(), []);
});

test("MCP dispatch and whip emit exact localImage inputs and archive only compact metadata", async (t) => {
  const files = fixture(t);
  const { cwd, write } = files;
  // A real managed checkout keeps the image base distinct from the execution subdirectory.
  const git = (args, input) => execFileSync("git", args, { cwd, input, env: gitEnvironment(), windowsHide: true });
  git(["init", "-q", "-b", "main"]);
  git(["fast-import", "--quiet"], `commit refs/heads/main
committer Test <test@example.org> 1700000000 +0000
data 4
base
M 100644 inline app/index.txt
data 3
app

`);
  git(["restore", "--source=HEAD", "--staged", "--worktree", "--", "."]);
  const screenshot = write("../screenshot.png", Buffer.concat([png, Buffer.from("private image bytes")]));
  const photo = write("app/photo.jpeg", jpeg);
  const revision = write("revision.webp", webp);
  const { store, call, requests } = await connectMcp(t, files);
  const dispatch = await call("codex_dispatch", {
    cwd: path.join(cwd, "app"), worktree: true, preserve_subdir: true, sandbox: "workspace-write",
    prompt: "inspect", images: [screenshot, "photo.jpeg", { path: screenshot, detail: "high" }],
  });
  assert.ok(!dispatch.isError, dispatch.content[0].text);
  const [job] = store.loadJobsStrict();
  assert.equal(job.status, "completed", job.error);
  assert.equal(job.originRepoRoot, cwd);
  assert.equal(job.executionCwd, path.join(job.worktreePath, "app"));
  const whip = await call("codex_whip", {
    job_id: job.jobId, prompt: "review", images: [{ path: "revision.webp", detail: "original" }],
  });
  assert.ok(!whip.isError, whip.content[0].text);
  const raw = fs.readFileSync(store.JOBS_FILE, "utf8");
  const [saved] = JSON.parse(raw);
  assert.equal(saved.status, "completed", saved.error);
  assert.equal(saved.whipCount, 1);
  assert.deepEqual(saved.prompts.map((p) => p.images), [
    [{ name: "screenshot.png", sizeBytes: fs.statSync(screenshot).size, detail: "high" },
      { name: "photo.jpeg", sizeBytes: jpeg.length }],
    [{ name: "revision.webp", sizeBytes: webp.length, detail: "original" }],
  ]);
  assert.deepEqual(store.loadJobsStrict()[0].prompts, saved.prompts);
  for (const file of [screenshot, photo, revision]) assert.ok(!raw.includes(JSON.stringify(file)));
  assert.doesNotMatch(raw, /private image bytes|iVBORw0KGgo|data:image/);
  assert.match(saved.events.find((e) => e.type === "dispatch").text, /· 2 图/);
  assert.match(saved.events.find((e) => e.type === "whip").text, /· 1 图/);
  assert.deepEqual(fs.readdirSync(store.TURNS_DIR), []);
  const rpc = requests();
  assert.deepEqual(rpc.find(r => r.method === "thread/start").params.config.memories,
    { use_memories: false, generate_memories: false });
  assert.deepEqual(rpc.filter(({ method }) => method.startsWith("thread/")).map((r) => r.method),
    ["thread/start", "thread/resume"]);
  assert.deepEqual(rpc.filter(({ method }) => method === "turn/start").map((r) => r.params.input), [
    [textItem("inspect"), { type: "localImage", path: screenshot, detail: "high" }, { type: "localImage", path: photo }],
    [textItem("review"), { type: "localImage", path: revision, detail: "original" }],
  ]);

  const plain = await call("codex_whip", { job_id: job.jobId, prompt: "finish" });
  assert.ok(!plain.isError, plain.content[0].text);
  assert.deepEqual(requests().at(-1).params.input, [textItem("finish")]);
  assert.equal("images" in store.loadJobsStrict()[0].prompts.at(-1), false);
});

test("whip without an origin resolves from executionCwd, then falls back to cwd", async t => {
  const files = fixture(t);
  const { cwd, write } = files;
  const executionCwd = path.join(cwd, "sub");
  fs.mkdirSync(executionCwd);
  const direct = write("sample.png", png);
  const nested = write("sub/sample.png", png);
  const { store, call, requests } = await connectMcp(t, files);
  for (const [jobId, expected] of [["nested", nested], ["direct", direct]]) {
    store.updateJobs(jobs => {
      jobs.push({
        jobId, cwd, sessionId: "session", threadId: "thread", status: "completed", whipCount: 0,
        ...(jobId === "nested" ? { executionCwd } : {}),
      });
      return [];
    });
    const result = await call("codex_whip", { job_id: jobId, prompt: "check", images: ["sample.png"] });
    assert.ok(!result.isError, result.content[0].text);
    assert.deepEqual(requests().at(-1).params.input, [textItem("check"), { type: "localImage", path: expected }]);
  }
});

test("runner fails before Codex RPC if a validated image disappears or becomes text", async (t) => {
  const files = fixture(t);
  const { cwd, root, write } = files;
  const { store, call, requests } = await connectMcp(t, files);
  for (const remove of [true, false]) {
    const file = write("../staged.png", png);
    fs.writeFileSync(path.join(root, "change.json"), JSON.stringify({ file, remove }));
    await call("codex_dispatch", { cwd, prompt: "inspect", images: [file] });
    const [job] = store.loadJobsStrict();
    assert.equal(job.status, "failed");
    assert.match(job.error, remove ? /ENOENT/ : /文件头/);
    assert.ok(!JSON.stringify(job).includes(JSON.stringify(file).slice(1, -1)));
    assert.deepEqual(fs.readdirSync(store.TURNS_DIR), []);
    assert.deepEqual(requests(), []);
  }
});
