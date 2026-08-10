import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTempDir } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SESSION_HOOK = path.join(ROOT, "plugins", "codex", "scripts", "session-lifecycle-hook.mjs");

function runHook(args, options) {
  return new Promise((resolve) => {
    const child = spawn("node", [SESSION_HOOK, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ status: code, stderr }));
    child.stdin.end(options.input);
  });
}

test("session start snapshots Codex plugin data without overwriting the generic plugin variable", async () => {
  const repo = makeTempDir();
  const envFile = path.join(makeTempDir(), "claude-env.sh");
  const siblingPluginDataDir = makeTempDir("grok-plugin-data-");
  fs.writeFileSync(envFile, `export CLAUDE_PLUGIN_DATA='${siblingPluginDataDir}'\n`, "utf8");
  const codexPluginDataDir = makeTempDir("codex-plugin-data-");
  const transcriptPath = path.join(repo, "session.jsonl");

  const result = await runHook(["SessionStart"], {
    cwd: repo,
    env: {
      ...process.env,
      CLAUDE_ENV_FILE: envFile,
      CLAUDE_PLUGIN_DATA: codexPluginDataDir
    },
    input: JSON.stringify({
      hook_event_name: "SessionStart",
      session_id: "sess-current",
      transcript_path: transcriptPath,
      cwd: repo
    })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    fs.readFileSync(envFile, "utf8"),
    `export CLAUDE_PLUGIN_DATA='${siblingPluginDataDir}'\nexport CODEX_COMPANION_SESSION_ID='sess-current'\nexport CODEX_COMPANION_TRANSCRIPT_PATH='${transcriptPath}'\nexport CODEX_PLUGIN_DATA='${codexPluginDataDir}'\n`
  );
});
