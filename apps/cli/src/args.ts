export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** 轻量参数解析：支持 --key value、--key=value、布尔开关与短别名。 */
export class ArgParser {
  private readonly values = new Map<string, string[]>();
  private readonly positionals: string[] = [];

  constructor(
    argv: string[],
    private readonly booleanFlags: Set<string>,
    private readonly aliases: Record<string, string> = {},
  ) {
    for (let index = 0; index < argv.length; index += 1) {
      const token = argv[index];
      if (token === "--") {
        this.positionals.push(...argv.slice(index + 1));
        break;
      }
      if (!token.startsWith("-") || token === "-") {
        this.positionals.push(token);
        continue;
      }
      const trimmed = token.replace(/^--?/, "");
      const eq = trimmed.indexOf("=");
      const rawName = eq >= 0 ? trimmed.slice(0, eq) : trimmed;
      const name = this.aliases[rawName] ?? rawName;
      if (eq >= 0) {
        this.push(name, trimmed.slice(eq + 1));
        continue;
      }
      const next = argv[index + 1];
      if (!this.booleanFlags.has(name) && next !== undefined && !next.startsWith("-")) {
        this.push(name, next);
        index += 1;
      } else {
        this.push(name, "");
      }
    }
  }

  private push(name: string, value: string): void {
    const existing = this.values.get(name);
    if (existing) existing.push(value);
    else this.values.set(name, [value]);
  }

  has(name: string): boolean {
    return this.values.has(name);
  }

  value(name: string): string | undefined {
    return this.values.get(name)?.at(-1);
  }

  all(name: string): string[] {
    return this.values.get(name) ?? [];
  }

  rest(): string[] {
    return [...this.positionals];
  }

  assertKnown(allowed: string[]): void {
    const allowedSet = new Set(allowed);
    const unknown = [...this.values.keys()].filter((name) => !allowedSet.has(name));
    if (unknown.length > 0) {
      throw new UsageError(`未知参数：${unknown.map((name) => `--${name}`).join(", ")}`);
    }
  }
}

export function requireValue(parser: ArgParser, name: string, description: string): string {
  const value = parser.value(name);
  if (!value || value.length === 0) {
    throw new UsageError(`缺少 --${name}（${description}）`);
  }
  return value;
}

export function numberOption(parser: ArgParser, name: string, fallback?: number): number | undefined {
  const raw = parser.value(name);
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new UsageError(`--${name} 需要正数，收到：${raw}`);
  }
  return parsed;
}

export function csvOption(parser: ArgParser, name: string): string[] {
  return parser
    .all(name)
    .flatMap((value) => value.split(","))
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}
