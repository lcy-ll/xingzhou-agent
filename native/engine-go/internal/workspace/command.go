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
	"strings"
	"syscall"
	"time"
)

type CommandInput struct {
	Command   string   `json:"command"`
	Args      []string `json:"args"`
	Cwd       string   `json:"cwd"`
	TimeoutMS int      `json:"timeoutMs"`
	Purpose   string   `json:"purpose"`
}

type CommandResult struct {
	Command    string `json:"command"`
	Cwd        string `json:"cwd"`
	Purpose    string `json:"purpose,omitempty"`
	ExitCode   int    `json:"exitCode"`
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	DurationMS int64  `json:"durationMs"`
	TimedOut   bool   `json:"timedOut"`
	Cancelled  bool   `json:"cancelled"`
	Truncated  bool   `json:"truncated"`
}

var commandName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
var deniedCommands = strings.Fields("sudo su rm rmdir dd mkfs shutdown reboot halt kill killall chmod chown launchctl systemctl diskutil curl wget ssh scp nc telnet ftp sh bash zsh fish ksh security")
var unsafeGit = strings.Fields("push commit reset clean checkout switch rebase merge tag remote submodule config")
var allowedNPM = strings.Fields("run run-script test --version -v --help -h")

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
	exit := cmd.ProcessState.ExitCode()
	if errors.Is(err, exec.ErrWaitDelay) && exit == 0 {
		exit = -1
	}
	return CommandResult{
		Command: input.Command, Cwd: input.Cwd, Purpose: input.Purpose, ExitCode: exit,
		Stdout: strings.ToValidUTF8(stdout.String(), "�"), Stderr: strings.ToValidUTF8(stderr.String(), "�"),
		DurationMS: time.Since(started).Milliseconds(), TimedOut: errors.Is(runCtx.Err(), context.DeadlineExceeded),
		Cancelled: errors.Is(runCtx.Err(), context.Canceled), Truncated: stdout.truncated || stderr.truncated,
	}, nil
}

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

func commandEnvironment() ([]string, []string) {
	prefix := filepath.SplitList(os.Getenv("PATH"))
	dirs := make([]string, 0, len(prefix)+5)
	for _, dir := range append(prefix, "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin") {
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

type cappedOutput struct {
	bytes.Buffer
	truncated bool
}

func (out *cappedOutput) Write(data []byte) (int, error) {
	size := min(len(data), 16*1024-out.Len())
	_, _ = out.Buffer.Write(data[:size])
	out.truncated = out.truncated || size < len(data)
	return len(data), nil
}
