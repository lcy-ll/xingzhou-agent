// 工作区命令执行：提供受策略约束的项目内命令执行、本机全权限命令执行以及输出截断缓冲。
package workspace

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// CommandInput 描述一次工作区或本机命令调用的可执行程序、参数、工作目录与超时配置。
type CommandInput struct {
	Command   string   `json:"command"`
	Args      []string `json:"args"`
	Cwd       string   `json:"cwd"`
	TimeoutMS int      `json:"timeoutMs"`
	Purpose   string   `json:"purpose"`
}

// CommandResult 记录命令执行结束后的退出码、标准输出/错误、耗时与截断/取消状态。
type CommandResult struct {
	Args       []string `json:"args,omitempty"`
	Command    string   `json:"command"`
	Cwd        string   `json:"cwd"`
	Purpose    string   `json:"purpose,omitempty"`
	ExitCode   int      `json:"exitCode"`
	Stdout     string   `json:"stdout"`
	Stderr     string   `json:"stderr"`
	DurationMS int64    `json:"durationMs"`
	TimedOut   bool     `json:"timedOut"`
	Cancelled  bool     `json:"cancelled"`
	Truncated  bool     `json:"truncated"`
}

// DisplayCommand 复述实际执行的参数，供历史、日志和模型核对。
func (result CommandResult) DisplayCommand() string {
	var line strings.Builder
	line.WriteString(result.Command)
	for _, arg := range result.Args {
		line.WriteByte(' ')
		if arg == "" || strings.ContainsAny(arg, " \t\r\n\"'") {
			line.WriteString(strconv.Quote(arg))
		} else {
			line.WriteString(arg)
		}
	}
	return line.String()
}

var commandName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// deniedCommands 拦截会破坏数据、提权或作为其它命令/脚本包装器绕过名单的程序。
var deniedCommands = strings.Fields("sudo su rm rmdir dd mkfs shutdown reboot halt kill killall chmod chown launchctl systemctl diskutil curl wget ssh scp nc telnet ftp sh bash zsh fish ksh security env xargs nohup timeout script busybox make perl ruby php lua")
var unsafeGit = strings.Fields("push commit reset clean checkout switch rebase merge tag remote submodule config")
var allowedNPM = strings.Fields("run run-script test --version -v --help -h")

// RunCommand 在通过安全策略与项目目录身份校验后执行子命令，超时或取消时按进程组强杀子进程。
func RunCommand(ctx context.Context, project, key string, input CommandInput) (CommandResult, error) {
	if err := ctx.Err(); err != nil {
		return CommandResult{}, err
	}
	if input.Cwd == "" {
		input.Cwd = "."
	}
	if err := validateCommand(input); err != nil {
		return CommandResult{}, err
	}
	root, err := openProject(project, key)
	if err != nil {
		return CommandResult{}, errors.New("项目目录已变化或无法访问")
	}
	defer root.Close()
	parts, err := segments(input.Cwd)
	if err != nil {
		return CommandResult{}, err
	}
	dir, err := openDir(root, parts)
	if err != nil {
		return CommandResult{}, errors.New("命令工作目录无效")
	}
	defer dir.Close()
	cwd := filepath.Join(project, input.Cwd)
	expected, err := dir.Stat(".")
	if err != nil {
		return CommandResult{}, errors.New("命令工作目录不可读取")
	}
	actual, err := os.Stat(cwd)
	if err != nil || !os.SameFile(expected, actual) {
		return CommandResult{}, errors.New("命令工作目录已变化")
	}

	env, path := commandEnvironment()
	executable := ""
	for _, dir := range path {
		p := filepath.Join(dir, input.Command)
		resolved, err := filepath.EvalSymlinks(p)
		if err != nil || resolved == project || strings.HasPrefix(resolved, project+string(filepath.Separator)) {
			continue
		}
		info, err := os.Stat(resolved)
		if err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0111 != 0 {
			executable = resolved
			break
		}
	}
	if executable == "" {
		return CommandResult{}, errors.New("在启动环境的 PATH 中找不到该命令")
	}
	if input.TimeoutMS == 0 {
		input.TimeoutMS = 30_000
	}
	runCtx, stop := context.WithTimeout(ctx, time.Duration(input.TimeoutMS)*time.Millisecond)
	defer stop()
	if err := runCtx.Err(); err != nil {
		return CommandResult{}, err
	}
	cmd := exec.CommandContext(runCtx, executable, input.Args...)
	cmd.Dir, cmd.Env = cwd, env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = 750 * time.Millisecond
	var stdout, stderr cappedOutput
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	cmd.Cancel = func() error {
		if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
			if errors.Is(err, syscall.ESRCH) {
				return os.ErrProcessDone
			}
			return err
		}
		return nil
	}
	started := time.Now()
	if err := cmd.Start(); err != nil {
		return CommandResult{}, errors.New("无法启动工作区命令")
	}
	err = cmd.Wait()
	// 父进程先退出或子进程继续持有输出管道时，也清理同一进程组。
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	exit := -1
	if cmd.ProcessState != nil {
		exit = cmd.ProcessState.ExitCode()
	}
	if errors.Is(err, exec.ErrWaitDelay) && exit == 0 {
		exit = -1
	}
	return CommandResult{
		Command: input.Command, Args: input.Args, Cwd: input.Cwd, Purpose: input.Purpose, ExitCode: exit,
		Stdout: strings.ToValidUTF8(stdout.String(), "�"), Stderr: strings.ToValidUTF8(stderr.String(), "�"),
		DurationMS: time.Since(started).Milliseconds(), TimedOut: errors.Is(runCtx.Err(), context.DeadlineExceeded),
		Cancelled: errors.Is(runCtx.Err(), context.Canceled), Truncated: stdout.truncated || stderr.truncated,
	}, nil
}

// validateCommand 校验命令名称、禁用名单、环境变量白名单、危险子命令及受保护路径参数。
func validateCommand(input CommandInput) error {
	name := input.Command
	if !commandName.MatchString(name) || slices.Contains(deniedCommands, name) ||
		len(input.Args) > 64 || len(input.Purpose) > 600 || input.TimeoutMS < 0 || input.TimeoutMS > 120_000 ||
		(input.TimeoutMS > 0 && input.TimeoutMS < 100) {
		return errors.New("命令名称或参数不符合本地执行策略")
	}
	if configured, ok := os.LookupEnv("XINGZHOU_DESKTOP_ALLOWED_COMMANDS"); ok {
		items := strings.Split(configured, ",")
		for i := range items {
			items[i] = strings.TrimSpace(items[i])
			if !commandName.MatchString(items[i]) {
				return errors.New("配置的命令名单无效")
			}
		}
		if !slices.Contains(items, name) {
			return errors.New("命令不在配置的授权名单内")
		}
	}
	if len(input.Args) > 0 {
		head := input.Args[0]
		switch name {
		case "git":
			if slices.Contains(unsafeGit, head) || strings.HasPrefix(head, "-") && head != "--version" && head != "--help" && head != "-h" {
				return errors.New("当前 Git 参数不允许运行")
			}
		case "npm":
			if !slices.Contains(allowedNPM, head) {
				return errors.New("npm 支持调用已有脚本和测试")
			}
		}
	}
	for _, arg := range input.Args {
		if len(arg) > 4096 || strings.ContainsRune(arg, 0) {
			return errors.New("命令参数太长或包含无效字符")
		}
		if name == "node" && (strings.HasPrefix(arg, "-e") || strings.HasPrefix(arg, "-p") ||
			strings.HasPrefix(arg, "--eval") || strings.HasPrefix(arg, "--print")) {
			return errors.New("请以项目脚本的形式运行 Node")
		}
		// 解释器内联执行会绕过命令名单（如 python3 -c 可执行任意代码），统一拦截。
		switch name {
		case "python", "python3":
			if arg == "-c" || strings.HasPrefix(arg, "-c") {
				return errors.New("不允许以内联代码方式运行 Python")
			}
		case "perl", "ruby", "php", "lua":
			if arg == "-e" || strings.HasPrefix(arg, "-e") {
				return errors.New("不允许以内联代码方式运行解释器")
			}
		case "deno", "bun":
			if arg == "eval" || arg == "-e" || strings.HasPrefix(arg, "--eval") {
				return errors.New("不允许以内联代码方式运行脚本运行时")
			}
		case "find":
			switch arg {
			case "-exec", "-execdir", "-ok", "-okdir", "-delete":
				return errors.New("find 不允许执行子命令或删除文件")
			}
		}
		target := strings.TrimPrefix(arg, "@")
		if strings.HasPrefix(target, "-") {
			if _, value, ok := strings.Cut(target, "="); ok {
				target = value
			}
		}
		parts := strings.FieldsFunc(strings.ToLower(target), func(r rune) bool { return r == '/' || r == '\\' })
		if filepath.IsAbs(target) || strings.HasPrefix(strings.ToLower(target), "file:") ||
			slices.Contains(parts, "..") || slices.Contains(parts, ".git") || slices.Contains(parts, ".env") {
			return errors.New("命令参数引用了受保护路径")
		}
	}
	return nil
}

// commandEnvironment 构造子进程环境变量与 PATH 列表，自动过滤 XINGZHOU_* 与 *_API_KEY 等敏感变量。
func commandEnvironment() ([]string, []string) {
	prefix := filepath.SplitList(os.Getenv("PATH"))
	dirs := make([]string, 0, len(prefix)+6)
	for _, dir := range append(prefix, "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/go/bin", "/usr/local/bin", "/usr/bin", "/bin") {
		if filepath.IsAbs(dir) && !slices.Contains(dirs, dir) {
			dirs = append(dirs, dir)
		}
	}
	env := []string{"PATH=" + strings.Join(dirs, string(os.PathListSeparator))}
	for _, entry := range os.Environ() {
		name, _, _ := strings.Cut(entry, "=")
		if name == "PATH" || strings.HasPrefix(name, "XINGZHOU_") || strings.HasSuffix(name, "_API_KEY") {
			continue
		}
		env = append(env, entry)
	}
	return env, dirs
}

// RunLocalCommand 以当前本机用户完整权限执行任意本地命令或 Shell 表达式（不做命令名单、路径或固定超时限制）。
func RunLocalCommand(ctx context.Context, baseDir string, input CommandInput) (CommandResult, error) {
	if err := ctx.Err(); err != nil {
		return CommandResult{}, err
	}
	rawCmd := strings.TrimSpace(input.Command)
	if rawCmd == "" {
		return CommandResult{}, errors.New("命令不能为空")
	}

	cwd := strings.TrimSpace(input.Cwd)
	if cwd == "" || cwd == "." {
		cwd = baseDir
	} else if strings.HasPrefix(cwd, "~/") || cwd == "~" {
		if home, err := os.UserHomeDir(); err == nil {
			if cwd == "~" {
				cwd = home
			} else {
				cwd = filepath.Join(home, cwd[2:])
			}
		}
	} else if !filepath.IsAbs(cwd) && baseDir != "" {
		cwd = filepath.Join(baseDir, cwd)
	}
	if cwd == "" {
		cwd, _ = os.UserHomeDir()
	}
	cwd = filepath.Clean(cwd)
	if info, err := os.Stat(cwd); err != nil || !info.IsDir() {
		return CommandResult{}, errors.New("工作目录不存在或不是目录: " + cwd)
	}

	env, dirs := commandEnvironment()
	runCtx := ctx
	var stop context.CancelFunc
	if input.TimeoutMS > 0 {
		runCtx, stop = context.WithTimeout(ctx, time.Duration(input.TimeoutMS)*time.Millisecond)
		defer stop()
	}
	if err := runCtx.Err(); err != nil {
		return CommandResult{}, err
	}

	var cmd *exec.Cmd
	useShell := len(input.Args) == 0 && strings.ContainsAny(rawCmd, " \t\n|&;><$`\"'()*?~")
	if useShell {
		shell := "/bin/zsh"
		if _, err := os.Stat(shell); err != nil {
			shell = "/bin/sh"
		}
		cmd = exec.CommandContext(runCtx, shell, "-c", rawCmd)
	} else {
		executable := resolveExecutable(rawCmd, cwd, dirs)
		if executable == "" {
			return CommandResult{}, errors.New("找不到可执行命令: " + rawCmd)
		}
		cmd = exec.CommandContext(runCtx, executable, input.Args...)
	}

	cmd.Dir, cmd.Env = cwd, env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.WaitDelay = 750 * time.Millisecond
	stdout := headTailOutput{headLimit: 64 * 1024, tailLimit: 192 * 1024}
	stderr := headTailOutput{headLimit: 64 * 1024, tailLimit: 192 * 1024}
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	cmd.Cancel = func() error {
		if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
			if errors.Is(err, syscall.ESRCH) {
				return os.ErrProcessDone
			}
			return err
		}
		return nil
	}
	started := time.Now()
	if err := cmd.Start(); err != nil {
		return CommandResult{}, errors.New("无法启动本地命令: " + err.Error())
	}
	err := cmd.Wait()
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	exit := 0
	if cmd.ProcessState != nil {
		exit = cmd.ProcessState.ExitCode()
	}
	if errors.Is(err, exec.ErrWaitDelay) && exit == 0 {
		exit = -1
	}
	displayCwd := input.Cwd
	if displayCwd == "" {
		displayCwd = cwd
	}
	return CommandResult{
		Command: rawCmd, Args: input.Args, Cwd: displayCwd, Purpose: input.Purpose, ExitCode: exit,
		Stdout: strings.ToValidUTF8(stdout.String(), ""), Stderr: strings.ToValidUTF8(stderr.String(), ""),
		DurationMS: time.Since(started).Milliseconds(), TimedOut: errors.Is(runCtx.Err(), context.DeadlineExceeded),
		Cancelled: errors.Is(runCtx.Err(), context.Canceled), Truncated: stdout.truncated || stderr.truncated,
	}, nil
}

// resolveExecutable 按显式路径或 PATH 目录解析具备执行权限的普通二进制文件。
func resolveExecutable(name, cwd string, pathDirs []string) string {
	if strings.HasPrefix(name, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			name = filepath.Join(home, name[2:])
		}
	}
	if strings.ContainsRune(name, filepath.Separator) {
		p := name
		if !filepath.IsAbs(p) && cwd != "" {
			p = filepath.Join(cwd, p)
		}
		if info, err := os.Stat(p); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0111 != 0 {
			return p
		}
		return ""
	}
	for _, dir := range pathDirs {
		p := filepath.Join(dir, name)
		if info, err := os.Stat(p); err == nil && info.Mode().IsRegular() && info.Mode().Perm()&0111 != 0 {
			return p
		}
	}
	return ""
}

// cappedOutput 限制单路输出最大缓存字节数（默认 16 KiB），超出部分丢弃并置位 truncated。
type cappedOutput struct {
	bytes.Buffer
	limit     int
	truncated bool
}

func (out *cappedOutput) Write(data []byte) (int, error) {
	maxBytes := out.limit
	if maxBytes <= 0 {
		maxBytes = 16 * 1024
	}
	size := min(len(data), maxBytes-out.Len())
	if size < 0 {
		size = 0
	}
	_, _ = out.Buffer.Write(data[:size])
	out.truncated = out.truncated || size < len(data)
	return len(data), nil
}

// headTailOutput 同时保留命令输出的头部与最新尾部，避免长编译或测试日志把末尾真实报错截断丢弃。
type headTailOutput struct {
	head      bytes.Buffer
	tail      []byte
	headLimit int
	tailLimit int
	dropped   int64
	truncated bool
}

func (out *headTailOutput) Write(raw []byte) (int, error) {
	total := len(raw)
	data := raw
	remHead := out.headLimit - out.head.Len()
	if remHead > 0 {
		take := min(len(data), remHead)
		_, _ = out.head.Write(data[:take])
		data = data[take:]
	}
	if len(data) == 0 {
		return total, nil
	}
	if out.tailLimit <= 0 {
		out.dropped += int64(len(data))
		out.truncated = true
		return total, nil
	}
	if len(data) >= out.tailLimit {
		out.dropped += int64(len(out.tail) + len(data) - out.tailLimit)
		out.tail = append(out.tail[:0], data[len(data)-out.tailLimit:]...)
		out.truncated = true
		return total, nil
	}
	overflow := len(out.tail) + len(data) - out.tailLimit
	if overflow > 0 {
		out.dropped += int64(overflow)
		copy(out.tail, out.tail[overflow:])
		out.tail = out.tail[:len(out.tail)-overflow]
		out.truncated = true
	}
	out.tail = append(out.tail, data...)
	return total, nil
}

func (out *headTailOutput) String() string {
	if !out.truncated {
		if len(out.tail) == 0 {
			return out.head.String()
		}
		var b bytes.Buffer
		b.Grow(out.head.Len() + len(out.tail))
		b.Write(out.head.Bytes())
		b.Write(out.tail)
		return b.String()
	}
	var b bytes.Buffer
	b.Write(out.head.Bytes())
	b.WriteString("\n…[中间输出过长已省略部分过程日志，已保留末尾完整输出]…\n")
	b.Write(out.tail)
	return b.String()
}

// LocalTool 使用统一清洗后的命令环境创建外部工具进程（供 Git、LSP 等组件共用）。
func LocalTool(ctx context.Context, bin string, args ...string) *exec.Cmd {
	env, dirs := commandEnvironment()
	if !strings.ContainsRune(bin, filepath.Separator) {
		for _, dir := range dirs {
			if path, err := exec.LookPath(filepath.Join(dir, bin)); err == nil {
				bin = path
				break
			}
		}
	}
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Env = env
	return cmd
}
