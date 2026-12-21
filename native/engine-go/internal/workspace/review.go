package workspace

import "strings"

// IsSafeAutoReviewCommand 按命令白名单与危险片段黑名单判断命令能否被「自动审查」模式直接放行。
// 只放行常见只读/构建/测试类开发命令：不包含通用脚本解释器（node/python/make/swift 等）与
// 会改写仓库状态的 Git 子命令；同时拒绝引用绝对路径、主目录或上级目录的参数，避免借白名单命令越出项目。
func IsSafeAutoReviewCommand(line string) bool {
	line = strings.TrimSpace(line)
	if line == "" {
		return false
	}
	lower := strings.ToLower(line)
	for _, bad := range []string{
		"sudo ", "rm ", "rmdir ", "chmod ", "chown ", "mkfs", "dd ", "shutdown", "reboot", "kill ", "pkill",
		"curl", "wget", "| sh", "| bash", "|sh", "|bash", "push --force", "push -f", "reset --hard", "clean -fd",
		"> /", ">>/", "$(", "`", ";", "&&", "||", "|", ">", "<", "&",
		" -exec", " -execdir", " -ok", " -okdir", " -delete",
	} {
		if strings.Contains(lower, bad) {
			return false
		}
	}
	fields := strings.Fields(line)
	if len(fields) == 0 {
		return false
	}
	for _, arg := range fields[1:] {
		if unsafeAutoReviewArg(arg) {
			return false
		}
	}
	switch fields[0] {
	case "git":
		if len(fields) < 2 {
			return false
		}
		// 仅放行只读子命令；add/commit/checkout/switch/stash 等会改写仓库或触发钩子，需人工确认。
		switch fields[1] {
		case "status", "diff", "log", "show", "rev-parse":
			return true
		}
		return false
	case "go", "cargo":
		if len(fields) < 2 {
			return false
		}
		// run 会编译并执行项目内任意入口，不放行。
		switch fields[1] {
		case "test", "build", "vet", "list", "version", "check", "fmt":
			return true
		}
		return false
	case "npm", "pnpm", "yarn", "bun":
		if len(fields) < 2 {
			return false
		}
		// exec/install/add/ci 可执行任意包脚本或安装脚本，不放行。
		switch fields[1] {
		case "test", "run", "build", "lint":
			return true
		}
		return false
	case "ls", "cat", "head", "tail", "wc", "pwd", "echo", "rg", "grep", "find", "tsc", "eslint", "pytest":
		return true
	}
	return false
}

// unsafeAutoReviewArg 判断参数是否引用项目外路径（绝对路径、主目录、上级目录或 file: URL）。
func unsafeAutoReviewArg(arg string) bool {
	value := strings.Trim(arg, `"'`)
	if idx := strings.IndexAny(value, "="); idx >= 0 && strings.HasPrefix(value, "-") {
		value = value[idx+1:]
	}
	value = strings.Trim(value, `"'`)
	if value == "" {
		return false
	}
	if value == "~" || strings.HasPrefix(value, "~/") || value == ".." || strings.HasPrefix(value, "../") ||
		strings.HasPrefix(value, "file:") {
		return true
	}
	// 绝对路径（含 ~user 形式不常见，统一按前缀 / 判断）；URL 以 scheme:// 开头不受影响。
	if strings.HasPrefix(value, "/") || strings.HasPrefix(value, "~") {
		return true
	}
	return strings.Contains(value, "/../") || strings.HasSuffix(value, "/..")
}
