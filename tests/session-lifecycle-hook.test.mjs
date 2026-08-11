import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTempDir } from "./helpers.mjs";
import { loadState, resolveStateDir, saveState } from "../plugins/codex/scripts/lib/state.mjs";
import { runStopHook } from "../plugins/codex/scripts/stop-review-gate-hook.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SESSION_HOOK = path.join(ROOT, "plugins", "codex", "scripts", "session-lifecycle-hook.mjs");

function runHook(script, args, options) {
  return new Promise((resolve) => {
    const env = { ...options.env };
    for (const name of Object.keys(env)) {
      if (name.startsWith("NODE_TEST_")) {
        delete env[name];
      }
    }
    const child = spawn(process.execPath, [script, ...args], {
      cwd: options.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
    child.stdin.end(options.input);
  });
}

function withCodexPluginData(pluginDataDir, callback) {
  const previous = process.env.CODEX_PLUGIN_DATA;
  process.env.CODEX_PLUGIN_DATA = pluginDataDir;
  try {
    return callback();
  } finally {
    if (previous == null) {
      delete process.env.CODEX_PLUGIN_DATA;
    } else {
      process.env.CODEX_PLUGIN_DATA = previous;
    }
  }
}

function appendSiblingEnv(envFile, pluginDataDir) {
  fs.appendFileSync(envFile, `export CLAUDE_PLUGIN_DATA='${pluginDataDir}'\n`, "utf8");
}

function sourceHookEnv(envFile) {
  return new Promise((resolve) => {
    const script = 'set -a; . "$1"; printf "%s\\0%s\\0%s\\0" "$CODEX_PLUGIN_DATA" "$CLAUDE_PLUGIN_DATA" "$PREEXISTING"';
    const child = spawn("bash", ["-c", script, "bash", envFile], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    const chunks = [];
    let stderr = "";
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      const [codexPluginData, claudePluginData, preexisting] = Buffer.concat(chunks).toString("utf8").split("\0");
      resolve({ status: code, stderr, codexPluginData, claudePluginData, preexisting });
    });
  });
}

test("session start snapshots Codex plugin data without overwriting the generic plugin variable", async () => {
  const repo = makeTempDir();
  const envFile = path.join(makeTempDir(), "claude-env.sh");
  const siblingPluginDataDir = makeTempDir("grok-plugin-data-");
  fs.writeFileSync(envFile, `export CLAUDE_PLUGIN_DATA='${siblingPluginDataDir}'\n`, "utf8");
  const codexPluginDataDir = makeTempDir("codex-plugin-data-");
  const transcriptPath = path.join(repo, "session.jsonl");

  const result = await runHook(SESSION_HOOK, ["SessionStart"], {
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

for (const order of ["codex-first", "sibling-first"]) {
  test(`session hook state root is isolated when invoked ${order}`, async () => {
    const repo = makeTempDir();
    const envFile = path.join(makeTempDir(), "claude-env.sh");
    fs.writeFileSync(envFile, `export PREEXISTING='keep '"'"'quoted'"'"''\n`, "utf8");
    const codexPluginDataDir = makeTempDir("codex-plugin-data-");
    const siblingPluginDataDir = makeTempDir("grok-plugin-data-");

    if (order === "sibling-first") {
      appendSiblingEnv(envFile, siblingPluginDataDir);
    }
    const result = await runHook(SESSION_HOOK, ["SessionStart"], {
      cwd: repo,
      env: {
        ...process.env,
        CLAUDE_ENV_FILE: envFile,
        CLAUDE_PLUGIN_DATA: codexPluginDataDir
      },
      input: JSON.stringify({ session_id: "sess-order", cwd: repo })
    });
    if (order === "codex-first") {
      appendSiblingEnv(envFile, siblingPluginDataDir);
    }

    assert.equal(result.status, 0, result.stderr);
    const sourced = await sourceHookEnv(envFile);
    assert.equal(sourced.status, 0, sourced.stderr);
    assert.equal(sourced.preexisting, "keep 'quoted'");
    assert.equal(sourced.codexPluginData, codexPluginDataDir);
    assert.equal(sourced.claudePluginData, siblingPluginDataDir);

    const stateDir = withCodexPluginData(sourced.codexPluginData, () => resolveStateDir(repo));
    assert.equal(stateDir.startsWith(path.join(codexPluginDataDir, "state", "codex")), true);
    assert.equal(stateDir.startsWith(path.join(siblingPluginDataDir, "state")), false);
  });
}

test("session end cleans persistent Codex state when only hook-scoped plugin data is available", async () => {
  const repo = makeTempDir();
  const codexPluginDataDir = makeTempDir("codex-plugin-data-");
  withCodexPluginData(codexPluginDataDir, () => {
    saveState(repo, {
      config: { stopReviewGate: false },
      jobs: [{ id: "completed-job", status: "completed", sessionId: "sess-end" }]
    });
  });

  const hookEnv = {
    ...process.env,
    CLAUDE_PLUGIN_DATA: codexPluginDataDir,
    CLAUDE_ENV_FILE: "",
    CODEX_COMPANION_SESSION_ID: ""
  };
  delete hookEnv.CODEX_PLUGIN_DATA;
  const result = await runHook(SESSION_HOOK, ["SessionEnd"], {
    cwd: repo,
    env: hookEnv,
    input: JSON.stringify({ session_id: "sess-end", cwd: repo })
  });

  assert.equal(result.status, 0, result.stderr);
  const state = withCodexPluginData(codexPluginDataDir, () => loadState(repo));
  assert.deepEqual(state.jobs, []);
});

test("stop hook reads persistent Codex state when only hook-scoped plugin data is available", () => {
  const repo = makeTempDir();
  const codexPluginDataDir = makeTempDir("codex-plugin-data-");
  withCodexPluginData(codexPluginDataDir, () => {
    saveState(repo, {
      config: { stopReviewGate: false },
      jobs: [{ id: "persistent-job", status: "running" }]
    });
    assert.equal(resolveStateDir(repo).startsWith(path.join(codexPluginDataDir, "state", "codex")), true);
    assert.equal(loadState(repo).jobs[0]?.id, "persistent-job");
  });

  const previousCodexPluginData = process.env.CODEX_PLUGIN_DATA;
  const previousClaudePluginData = process.env.CLAUDE_PLUGIN_DATA;
  const previousSessionId = process.env.CODEX_COMPANION_SESSION_ID;
  const previousWrite = process.stderr.write;
  let stderr = "";
  delete process.env.CODEX_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = codexPluginDataDir;
  delete process.env.CODEX_COMPANION_SESSION_ID;
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  try {
    runStopHook({ cwd: repo });
  } finally {
    process.stderr.write = previousWrite;
    if (previousCodexPluginData == null) delete process.env.CODEX_PLUGIN_DATA;
    else process.env.CODEX_PLUGIN_DATA = previousCodexPluginData;
    if (previousClaudePluginData == null) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = previousClaudePluginData;
    if (previousSessionId == null) delete process.env.CODEX_COMPANION_SESSION_ID;
    else process.env.CODEX_COMPANION_SESSION_ID = previousSessionId;
  }

  assert.match(stderr, /Codex task persistent-job is still running\./);
});
