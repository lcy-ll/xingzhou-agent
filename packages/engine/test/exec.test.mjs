import test from "node:test";
import assert from "node:assert/strict";
import { execCommand } from "../dist/index.js";
import { cleanup, makeProject, read } from "./helpers.mjs";

const POSIX = process.platform !== "win32";

/** 直接子进程退出，但后代仍在跑并继承 stdout/stderr 管道。 */
const ORPHAN = `import { spawn } from "node:child_process";
import * as fs from "node:fs";

const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "inherit" });
fs.writeFileSync("orphan.pid", String(child.pid));
process.exit(0);
`;

/** 忽略 SIGTERM 的进程，用于验证 SIGKILL 升级与有限等待。 */
const STUBBORN = `import * as fs from "node:fs";

fs.writeFileSync("stubborn.pid", String(process.pid));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`;

/**
 * 直接子进程派生同组后代：后代通过 IPC 报就绪后断开 IPC，
 * 不继承 stdout/stderr（父进程一退出 close 立刻到达），并忽略 SIGTERM。
 */
const IPC_ORPHAN_PARENT = `import { spawn } from "node:child_process";
import * as fs from "node:fs";

const child = spawn(process.execPath, ["./ipc-orphan-child.mjs"], {
  stdio: ["ignore", "ignore", "ignore", "ipc"],
});
child.on("message", (message) => {
  if (message !== "ready") return;
  fs.writeFileSync("ipc-orphan.pid", String(child.pid));
  child.disconnect();
});
setInterval(() => {}, 1000);
`;

const IPC_ORPHAN_CHILD = `process.on("SIGTERM", () => {});
process.on("SIGHUP", () => {});
if (process.send) process.send("ready", () => process.disconnect());
setInterval(() => {}, 1000);
`;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function waitGone(pid, timeoutMs = 5_000) {
  const startedAt = Date.now();
  while (isAlive(pid) && Date.now() - startedAt < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function pidFrom(projectDir, file) {
  const text = await read(projectDir, file);
  return Number(text.trim());
}

async function waitForPidFile(projectDir, file, timeoutMs = 4_000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      const pid = await pidFrom(projectDir, file);
      if (Number.isFinite(pid) && pid > 0) return pid;
    } catch {
      // 文件还没写出来
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`等待 ${file} 超时`);
}

function forceKill(pid) {
  if (!Number.isFinite(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // 已经退出
  }
}

test("超时终止整个进程组：直接子进程已退出、后代仍存活也会被清理", async () => {
  const dir = await makeProject({ "orphan.mjs": ORPHAN });
  let pid = null;
  try {
    const result = await execCommand(process.execPath, ["orphan.mjs"], {
      cwd: dir,
      timeoutMs: 800,
      // 拉长"直接子进程退出后等管道关闭"的窗口，确保是超时路径触发的整组清理
      closeGraceMs: 10_000,
    });
    assert.equal(result.timedOut, true);
    assert.ok(result.durationMs < 6_000, `耗时 ${result.durationMs}ms 应有界`);
    assert.equal(result.killedGroup, POSIX);

    pid = await pidFrom(dir, "orphan.pid");
    assert.ok(pid > 0);
    await waitGone(pid);
    assert.equal(isAlive(pid), false, `后代进程 ${pid} 应已被清理`);
  } finally {
    forceKill(pid);
    await cleanup(dir);
  }
});

test("取消同样终止整个进程组，并保留有界耗时", async () => {
  const dir = await makeProject({ "orphan.mjs": ORPHAN });
  let pid = null;
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 400);
    const result = await execCommand(process.execPath, ["orphan.mjs"], {
      cwd: dir,
      timeoutMs: 30_000,
      closeGraceMs: 10_000,
      signal: controller.signal,
    });
    assert.equal(result.cancelled, true);
    assert.equal(result.timedOut, false);
    assert.ok(result.durationMs < 6_000, `耗时 ${result.durationMs}ms 应有界`);

    pid = await pidFrom(dir, "orphan.pid");
    await waitGone(pid);
    assert.equal(isAlive(pid), false, `后代进程 ${pid} 应已被清理`);
  } finally {
    forceKill(pid);
    await cleanup(dir);
  }
});

test("取消时直接子进程先 close：不继承管道、忽略 SIGTERM 的同组后代在返回前也被清理", async () => {
  const dir = await makeProject({
    "ipc-orphan-parent.mjs": IPC_ORPHAN_PARENT,
    "ipc-orphan-child.mjs": IPC_ORPHAN_CHILD,
  });
  let pid = null;
  try {
    const controller = new AbortController();
    const running = execCommand(process.execPath, ["ipc-orphan-parent.mjs"], {
      cwd: dir,
      timeoutMs: 30_000,
      graceMs: 150,
      killWaitMs: 2_000,
      signal: controller.signal,
    });
    // 等后代通过 IPC 报就绪、父进程写完 pid 后再取消
    pid = await waitForPidFile(dir, "ipc-orphan.pid");
    controller.abort();

    const result = await running;
    assert.equal(result.cancelled, true);
    assert.equal(result.timedOut, false);
    assert.equal(result.killedGroup, POSIX);
    assert.ok(result.durationMs < 5_000, `耗时 ${result.durationMs}ms 应有界`);
    // 验收点：Promise 返回时后代必须已经不在运行，close 不能作为整组退出的依据
    assert.equal(isAlive(pid), false, `Promise 返回时后代进程 ${pid} 应已退出`);
  } finally {
    forceKill(pid);
    await cleanup(dir);
  }
});

test("超时路径同样在 Promise 返回前清理同组后代", async () => {
  const dir = await makeProject({
    "ipc-orphan-parent.mjs": IPC_ORPHAN_PARENT,
    "ipc-orphan-child.mjs": IPC_ORPHAN_CHILD,
  });
  let pid = null;
  try {
    const running = execCommand(process.execPath, ["ipc-orphan-parent.mjs"], {
      cwd: dir,
      timeoutMs: 2_000,
      graceMs: 150,
      killWaitMs: 2_000,
    });
    pid = await waitForPidFile(dir, "ipc-orphan.pid");
    const result = await running;
    assert.equal(result.timedOut, true);
    assert.equal(result.cancelled, false);
    assert.equal(result.killedGroup, POSIX);
    assert.ok(result.durationMs < 5_000, `耗时 ${result.durationMs}ms 应有界`);
    assert.equal(isAlive(pid), false, `Promise 返回时后代进程 ${pid} 应已退出`);
  } finally {
    forceKill(pid);
    await cleanup(dir);
  }
});

test("后代占着管道时不会无限等待：到等待上限后清理并结算", async () => {
  const dir = await makeProject({ "orphan.mjs": ORPHAN });
  let pid = null;
  try {
    const result = await execCommand(process.execPath, ["orphan.mjs"], {
      cwd: dir,
      timeoutMs: 30_000,
      closeGraceMs: 300,
    });
    assert.equal(result.timedOut, false);
    assert.equal(result.forced, true);
    assert.equal(result.exitCode, 0);
    assert.ok(result.durationMs < 5_000, `耗时 ${result.durationMs}ms 应有界`);

    pid = await pidFrom(dir, "orphan.pid");
    await waitGone(pid);
    assert.equal(isAlive(pid), false, `后代进程 ${pid} 应已被清理`);
  } finally {
    forceKill(pid);
    await cleanup(dir);
  }
});

test("忽略 SIGTERM 的进程会升级到 SIGKILL，等待仍然有界", async () => {
  const dir = await makeProject({ "stubborn.mjs": STUBBORN });
  let pid = null;
  try {
    const result = await execCommand(process.execPath, ["stubborn.mjs"], {
      cwd: dir,
      timeoutMs: 300,
      graceMs: 100,
      killWaitMs: 1_500,
    });
    assert.equal(result.timedOut, true);
    assert.ok(result.durationMs < 5_000, `耗时 ${result.durationMs}ms 应有界`);

    pid = await pidFrom(dir, "stubborn.pid");
    await waitGone(pid);
    assert.equal(isAlive(pid), false, `忽略 SIGTERM 的进程 ${pid} 也应被终止`);
  } finally {
    forceKill(pid);
    await cleanup(dir);
  }
});

test("普通命令正常结束，不额外等待、不触发整组终止", async () => {
  const dir = await makeProject({});
  try {
    const result = await execCommand(process.execPath, ["-e", "console.log('ok')"], {
      cwd: dir,
      timeoutMs: 10_000,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.cancelled, false);
    assert.equal(result.killedGroup, false);
    assert.equal(result.forced, false);
    assert.match(result.stdout, /ok/);
    assert.match(result.summary, /退出码 0/);
    assert.ok(result.durationMs < 1_000, `耗时 ${result.durationMs}ms 不应被 closeGrace 拖长`);
  } finally {
    await cleanup(dir);
  }
});

test("调用前已取消的信号不会卡住执行", async () => {
  const dir = await makeProject({});
  try {
    const controller = new AbortController();
    controller.abort();
    const result = await execCommand(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
      cwd: dir,
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    assert.equal(result.cancelled, true);
    assert.ok(result.durationMs < 5_000, `耗时 ${result.durationMs}ms 应有界`);
  } finally {
    await cleanup(dir);
  }
});
