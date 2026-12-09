import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CommandPolicy, DEFAULT_LIMITS, FileJournal, Workspace, createTools } from "../dist/index.js";

export async function makeProject(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
  }
  return dir;
}

export async function makeContext(dir, options = {}) {
  const workspace = await Workspace.open(dir);
  const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), "xingzhou-artifacts-"));
  const journal = new FileJournal(path.join(artifacts, "backup"));
  const controller = new AbortController();
  const changes = [];

  const context = {
    workspace,
    journal,
    policy: new CommandPolicy(options.authorization),
    limits: { ...DEFAULT_LIMITS, ...(options.limits ?? {}) },
    signal: controller.signal,
    onFileChanged: (event) => changes.push(event),
  };

  return {
    context,
    changes,
    controller,
    artifacts,
    tool(name) {
      const found = createTools().find((item) => item.name === name);
      if (!found) throw new Error(`未知工具 ${name}`);
      return found;
    },
  };
}

export async function cleanup(...dirs) {
  for (const dir of dirs) {
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function read(projectDir, rel) {
  return fs.readFile(path.join(projectDir, rel), "utf8");
}

export async function expectToolError(promise, code) {
  try {
    await promise;
  } catch (error) {
    if (code) {
      if (error.code !== code) {
        throw new Error(`期望错误码 ${code}，实际 ${error.code}：${error.message}`);
      }
    }
    return error;
  }
  throw new Error("期望调用失败，但成功返回");
}
