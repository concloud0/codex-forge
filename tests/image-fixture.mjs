import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

// Keep the real MCP server, detached runner and executeTurn. Only replace Codex transport.
export function offlineImageRuntime(root) {
  const log = path.join(root, "rpc.jsonl");
  const preload = path.join(root, "offline.mjs");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import { CodexAppServerClient } from "${new URL("../src/codex-runtime.mjs", import.meta.url).href}";
    const prototype = CodexAppServerClient.prototype;
    prototype.ensureConnected = async () => ({ resumedThreads: new Set(), startingTurns: new Map() });
    prototype.sendRequestOn = async (_, method, params) => {
      fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method, params }) + "\\n");
      if (method === "turn/start") return { promise: Promise.resolve({ turn: { status: "completed" } }) };
      if (method === "config/read") return { config: {} };
      return { thread: { id: "thread" } };
    };
    // Change a previously valid image only after the server hands off to a runner.
    if (process.argv[1]?.endsWith("job-runner.mjs") && !process.argv.includes("--detach-launch")) {
      const marker = ${JSON.stringify(path.join(root, "change.json"))};
      if (fs.existsSync(marker)) {
        const { file, remove } = JSON.parse(fs.readFileSync(marker));
        if (remove) fs.unlinkSync(file);
        else fs.writeFileSync(file, "private text");
      }
    }
  `);
  const env = {
    NODE_OPTIONS: "--import=" + pathToFileURL(preload).href,
    CODEX_BINARY_PATH: process.execPath,
    CODEX_FORGE_ALLOWED_ROOTS: path.join(root, "repo"),
    CODEX_FORGE_DISABLE_UPDATE_CHECK: "1",
  };
  const requests = () => fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [];
  return { env, requests };
}
