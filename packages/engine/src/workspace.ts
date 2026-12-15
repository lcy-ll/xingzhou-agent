import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { EngineError } from "./errors.js";
import { decodeUtf8Lossless } from "./text.js";

/** 这些目录既不允许写入，也不参与目录遍历与搜索。 */
export const SKIP_DIRECTORIES = new Set([".git", "node_modules", ".xingzhou", "coverage"]);

/** 递归搜索与文件查找默认跳过的构建产物、缓存与虚拟环境目录。 */
export const SEARCH_SKIP_DIRECTORIES = new Set([
  ...SKIP_DIRECTORIES,
  "dist",
  "build",
  "release",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "out",
  "target",
  "__pycache__",
  ".venv",
  "venv",
]);

/** 写保护：仓库元数据与依赖目录永远不通过工具修改。 */
export const WRITE_DENY_SEGMENTS = new Set([".git", "node_modules"]);

interface IgnoreRule {
  dirOnly: boolean;
  anchored: boolean;
  matcher: RegExp;
}

function globSegmentToRegExp(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseGitignore(raw: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const originalLine of raw.split(/\r?\n/)) {
    const line = originalLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const dirOnly = line.endsWith("/");
    let pattern = dirOnly ? line.slice(0, -1) : line;
    const anchored = pattern.startsWith("/");
    if (anchored) pattern = pattern.slice(1);
    if (!pattern) continue;
    const hasSlash = pattern.includes("/");
    const regexBody = globSegmentToRegExp(pattern);
    const matcher = anchored || hasSlash
      ? new RegExp(`^${regexBody}$`)
      : new RegExp(`^${regexBody}$`);
    rules.push({ dirOnly, anchored: anchored || hasSlash, matcher });
  }
  return rules;
}

function matchesGitignore(rel: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  const name = rel.split("/").pop() ?? rel;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    const target = rule.anchored ? rel : name;
    if (rule.matcher.test(target)) return true;
  }
  return false;
}

/**
 * 工作区：统一把工具参数里的相对路径解析为项目根内的绝对路径，
 * 并阻断绝对路径、`..` 越界以及指向根外的符号链接。
 */
export class Workspace {
  private constructor(readonly root: string) {}

  static async open(rootDir: string): Promise<Workspace> {
    const abs = path.resolve(rootDir);
    const stat = await fs.stat(abs).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new EngineError("not_a_directory", `项目目录不存在或不是目录：${rootDir}`);
    }
    return new Workspace(await fs.realpath(abs));
  }

  /** 解析并校验项目内相对路径。默认拒绝项目根（目录操作需显式 allowRoot）。 */
  async resolve(relative: string, options: { allowRoot?: boolean } = {}): Promise<{ abs: string; rel: string }> {
    if (typeof relative !== "string" || relative.includes("\0")) {
      throw new EngineError("invalid_path", "路径必须是非空字符串且不能包含空字符");
    }
    const normalizedInput = relative.replace(/\\/g, "/").trim();
    if (normalizedInput.length === 0) {
      throw new EngineError("invalid_path", "路径不能为空");
    }
    if (path.isAbsolute(normalizedInput) || /^[A-Za-z]:\//.test(normalizedInput)) {
      throw new EngineError("path_escape", `只接受项目内相对路径：${relative}`, { path: relative });
    }
    const abs = path.resolve(this.root, normalizedInput);
    const rel = path.relative(this.root, abs);
    if (rel === "" && !options.allowRoot) {
      throw new EngineError("invalid_path", `需要文件路径而不是项目根：${relative}`, { path: relative });
    }
    this.assertContained(abs, relative);
    return { abs, rel: rel === "" ? "." : rel.split(path.sep).join("/") };
  }

  assertContained(abs: string, displayPath: string): void {
    if (abs === this.root) return;
    if (!abs.startsWith(this.root + path.sep)) {
      throw new EngineError("path_escape", `路径越出项目目录：${displayPath}`, { path: displayPath, abs });
    }
  }

  /**
   * 校验真实路径（解引用符号链接后）仍在项目内。
   *
   * 目标或其中间目录尚不存在时，从目标逐级向上找到第一个真实存在的祖先，
   * 对它做 realpath，再把剩余的未创建段原样接回去做包含性校验。
   * 接回去之前逐段 lstat，确认每个「缺失段」确实不存在：realpath 失败并不等于
   * 路径不存在，悬空软链同样返回 ENOENT，而 writeFile 会穿透它写到项目外。
   * 任何情况下都不用未解析的路径兜底：无法确认真实位置时一律拒绝。
   */
  async assertRealContained(abs: string, displayPath: string): Promise<void> {
    await this.resolveRealContained(abs, displayPath);
  }

  private async resolveRealContained(abs: string, displayPath: string): Promise<string> {
    // 词法上必须先落在项目内，否则向上查找的循环没有合法的终点。
    this.assertContained(abs, displayPath);

    let existing = abs;
    const missing: string[] = [];
    for (;;) {
      try {
        const realAncestor = await fs.realpath(existing);
        await this.assertSegmentsAbsent(realAncestor, missing, displayPath, abs);
        const real = path.join(realAncestor, ...missing);
        this.assertContained(real, displayPath);
        return real;
      } catch (error) {
        if (error instanceof EngineError) throw error;
        const code = (error as NodeJS.ErrnoException)?.code;
        // 只有「这一段不存在」才允许继续向上；权限不足等未知情况不能当成可新建。
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          throw new EngineError("path_escape", `无法确认路径的真实位置，已拒绝访问：${displayPath}`, {
            path: displayPath,
            abs,
          });
        }
      }
      if (existing === this.root) {
        // 连项目根都无法解析：没有任何可依据的真实路径，直接拒绝。
        throw new EngineError("path_escape", `无法确认路径的真实位置，已拒绝访问：${displayPath}`, {
          path: displayPath,
          abs,
        });
      }
      const parent = path.dirname(existing);
      if (parent === existing) {
        throw new EngineError("path_escape", `路径越出项目目录：${displayPath}`, { path: displayPath, abs });
      }
      missing.unshift(path.basename(existing));
      existing = parent;
    }
  }

  /**
   * 逐级确认 missing 各段在磁盘上确实不存在。必须累加着拼（祖先 + 已查过的段 + 当前段），
   * 不能只看最后一段，否则中间夹着的悬空软链会被漏掉。
   */
  private async assertSegmentsAbsent(
    realAncestor: string,
    missing: string[],
    displayPath: string,
    abs: string,
  ): Promise<void> {
    let current = realAncestor;
    for (const segment of missing) {
      current = path.join(current, segment);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(current);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT") continue; // 这一段真的不存在，可以新建
        throw new EngineError("path_escape", `无法确认路径的真实位置，已拒绝访问：${displayPath}`, {
          path: displayPath,
          abs,
        });
      }
      // 走到这里说明 realpath 对它失败但它又在磁盘上：悬空软链或成环软链。
      if (stat.isSymbolicLink()) {
        throw new EngineError("path_escape", `路径经过失效的符号链接，已拒绝访问：${displayPath}`, {
          path: displayPath,
          abs,
        });
      }
      throw new EngineError("not_a_directory", `路径的某一段不是目录：${displayPath}`, {
        path: displayPath,
        abs,
      });
    }
  }

  assertWritable(rel: string): void {
    const segments = rel.split("/");
    for (const segment of segments) {
      if (WRITE_DENY_SEGMENTS.has(segment)) {
        throw new EngineError("write_denied", `该路径受保护，工具不允许修改：${rel}`, { path: rel });
      }
    }
  }

  async readText(rel: string, maxBytes: number): Promise<{ text: string; bytes: number; abs: string }> {
    const { abs } = await this.resolve(rel);
    await this.assertRealContained(abs, rel);
    const stat = await fs.stat(abs).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!stat) throw new EngineError("not_found", `文件不存在：${rel}`, { path: rel });
    if (!stat.isFile()) throw new EngineError("not_a_file", `不是普通文件：${rel}`, { path: rel });
    if (stat.size > maxBytes) {
      throw new EngineError("file_too_large", `文件超过可读上限 ${maxBytes} 字节：${rel}`, {
        path: rel,
        size: stat.size,
      });
    }
    const bytes = await fs.readFile(abs);
    const text = decodeUtf8Lossless(bytes);
    if (text === null) {
      throw new EngineError(
        "invalid_utf8",
        `文件包含无法无损解码的 UTF-8 字节，拒绝按文本处理：${rel}`,
        { path: rel, bytes: stat.size },
      );
    }
    return { text, bytes: stat.size, abs };
  }

  async resolveWritable(rel: string): Promise<{ abs: string; target: string }> {
    this.assertWritable(rel);
    const { abs, rel: normalized } = await this.resolve(rel);
    this.assertWritable(normalized);
    const target = await this.resolveRealContained(abs, rel);
    this.assertWritable(path.relative(this.root, target).split(path.sep).join("/"));
    return { abs, target };
  }

  async writeText(rel: string, text: string, maxBytes: number, beforeReplace?: (staged: BigIntStats) => Promise<void>): Promise<{ abs: string; bytes: number }> {
    const { abs, target } = await this.resolveWritable(rel);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxBytes) {
      throw new EngineError("file_too_large", `写入内容超过上限 ${maxBytes} 字节：${rel}`, { path: rel, bytes });
    }

    const parent = path.dirname(target);
    const existing = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (existing) {
      if (!existing.isFile()) throw new EngineError("not_a_file", `不是普通文件：${rel}`, { path: rel });
      // rename 只检查目录的写权限，额外检查现有文件的写权限。
      await fs.access(target, constants.W_OK);
    } else {
      await fs.mkdir(parent, { recursive: true });
    }

    const temporary = path.join(parent, `.xingzhou-write-${randomUUID()}.tmp`);
    const handle = await fs.open(temporary, "wx", existing ? 0o600 : 0o666);
    try {
      let staged: BigIntStats | undefined;
      try {
        await handle.writeFile(text, "utf8");
        // 只复制普通权限位。原子替换会为目标路径创建一个新 inode。
        if (existing) await handle.chmod(existing.mode & 0o777);
        await handle.sync();
        if (beforeReplace) staged = await handle.stat({ bigint: true });
      } finally {
        await handle.close();
      }
      if (staged) await beforeReplace?.(staged);
      await fs.rename(temporary, target);
    } catch (error) {
      try {
        await fs.unlink(temporary);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new AggregateError([error, cleanupError], `写入失败，且无法清理暂存文件：${temporary}`);
        }
      }
      throw error;
    }
    return { abs, bytes };
  }

  async removeFile(rel: string): Promise<void> {
    this.assertWritable(rel);
    const { abs } = await this.resolve(rel);
    await this.assertRealContained(abs, rel);
    await fs.rm(abs, { force: false });
  }

  async exists(rel: string): Promise<boolean> {
    try {
      const { abs } = await this.resolve(rel);
      await fs.stat(abs);
      return true;
    } catch {
      return false;
    }
  }

  private async loadGitignore(): Promise<IgnoreRule[]> {
    try {
      const { text } = await this.readText(".gitignore", 64 * 1024);
      return parseGitignore(text);
    } catch {
      return [];
    }
  }

  /** 列出项目内文件（相对路径、`/` 分隔），跳过构建产物与根 .gitignore 规则。 */
  async walkFiles(startRel: string, limit = 5_000): Promise<string[]> {
    const { abs: startAbs } = await this.resolve(startRel, { allowRoot: true });
    const stat = await fs.stat(startAbs).catch(() => null);
    if (!stat) throw new EngineError("not_found", `目录不存在：${startRel}`, { path: startRel });
    if (!stat.isDirectory()) throw new EngineError("not_a_directory", `不是目录：${startRel}`, { path: startRel });

    const ignoreRules = await this.loadGitignore();
    const files: string[] = [];
    const queue: string[] = [startAbs];
    while (queue.length > 0 && files.length < limit) {
      const current = queue.shift() as string;
      const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const childAbs = path.join(current, entry.name);
        const rel = path.relative(this.root, childAbs).split(path.sep).join("/");
        if (entry.isDirectory()) {
          if (SEARCH_SKIP_DIRECTORIES.has(entry.name)) continue;
          if (ignoreRules.length > 0 && matchesGitignore(rel, true, ignoreRules)) continue;
          queue.push(childAbs);
        } else if (entry.isFile()) {
          if (ignoreRules.length > 0 && matchesGitignore(rel, false, ignoreRules)) continue;
          files.push(rel);
          if (files.length >= limit) break;
        }
      }
    }
    return files;
  }
}
