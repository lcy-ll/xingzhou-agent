import { runDemo } from "@xingzhou/engine";
import { EventRenderer, formatChecks, formatDiff, formatJournal, formatSummary, type Painter } from "../format.js";

export interface DemoCommandOptions {
  keep?: boolean;
  dir?: string;
  json?: boolean;
  painter: Painter;
}

export async function runDemoCommand(options: DemoCommandOptions): Promise<number> {
  const renderer = new EventRenderer(options.json === true, options.painter);
  const demo = await runDemo({
    keep: options.keep,
    dir: options.dir,
    onEvent: (event) => renderer.handle(event),
  });
  renderer.finish();

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          passed: demo.passed,
          assertions: demo.assertions,
          projectDir: demo.projectDir,
          artifactsDir: demo.artifactsDir,
          backupDir: demo.backupDir,
          undone: demo.undone,
          task: demo.result.task,
          checks: demo.result.checks,
          diff: demo.result.diff,
          journal: demo.result.journal,
          events: demo.result.events,
        },
        null,
        2,
      )}\n`,
    );
    return demo.passed ? 0 : 1;
  }

  const out: string[] = [];
  out.push("", options.painter.bold("== 验收断言 =="));
  for (const assertion of demo.assertions) {
    const mark = assertion.passed ? options.painter.green("PASS") : options.painter.red("FAIL");
    out.push(`${mark} ${assertion.name} ${options.painter.dim(`(${assertion.detail})`)}`);
  }
  out.push("", options.painter.bold("== 检查结果 =="), ...formatChecks(demo.result.checks, options.painter));
  out.push("", options.painter.bold("== Diff =="), ...formatDiff(demo.result.diff, options.painter));
  out.push("", options.painter.bold("== 改动记录 =="), ...formatJournal(demo.result.journal, options.painter));
  out.push("", options.painter.bold("== 汇总 =="), ...formatSummary(demo.result, options.painter));
  out.push("", `${options.painter.bold("演示项目")} ${demo.projectDir}`);
  out.push(`${options.painter.bold("备份目录")} ${demo.backupDir}`);
  out.push(`${options.painter.bold("已清理")} ${demo.cleanedUp ? "是（用 --keep 保留现场）" : "否"}`);
  out.push(
    "",
    demo.passed
      ? options.painter.green("演示通过：定位 → 修改 → 验证 → diff → 撤销 闭环成立。")
      : options.painter.red("演示失败：存在未通过的断言。"),
  );
  process.stdout.write(`${out.join("\n")}\n`);
  return demo.passed ? 0 : 1;
}
