package workspace

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestRunCommandPolicyOutputAndCancellation(t *testing.T) {
	t.Setenv("XINGZHOU_DESKTOP_ALLOWED_COMMANDS", "printf,sleep")
	t.Setenv("XINGZHOU_MODEL_API_KEY", "test-secret")
	project, key, err := Resolve(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	work := filepath.Join(project, "src")
	if err := os.Mkdir(work, 0700); err != nil {
		t.Fatal(err)
	}
	run := func(ctx context.Context, input CommandInput) CommandResult {
		t.Helper()
		value, err := RunCommand(ctx, project, key, input)
		if err != nil {
			t.Fatal(err)
		}
		return value
	}
	result := run(context.Background(), CommandInput{Command: "printf", Args: []string{"甲;乙"}, Cwd: "src"})
	if result.ExitCode != 0 || result.Stdout != "甲;乙" || result.Cwd != "src" {
		t.Fatalf("参数应按原样传递: %+v", result)
	}
	_, err = RunCommand(context.Background(), project, key, CommandInput{Command: "pwd"})
	if err == nil {
		t.Fatal("配置的白名单必须生效")
	}
	_, err = RunCommand(context.Background(), project, key, CommandInput{Command: "printf", Cwd: ".."})
	if err == nil {
		t.Fatal("工作目录不得越出项目")
	}
	env, _ := commandEnvironment()
	for _, entry := range env {
		if entry == "XINGZHOU_MODEL_API_KEY=test-secret" {
			t.Fatal("子进程继承了模型密钥")
		}
	}
	timeout := run(context.Background(), CommandInput{Command: "sleep", Args: []string{"10"}, TimeoutMS: 100})
	if !timeout.TimedOut || timeout.ExitCode == 0 {
		t.Fatalf("超时未终止进程: %+v", timeout)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	time.AfterFunc(150*time.Millisecond, cancel)
	stopped := run(ctx, CommandInput{Command: "sleep", Args: []string{"10"}})
	if !stopped.Cancelled || stopped.TimedOut {
		t.Fatalf("取消状态错误: %+v", stopped)
	}
}

func TestRunLocalCommandUnrestricted(t *testing.T) {
	base := t.TempDir()
	res, err := RunLocalCommand(context.Background(), base, CommandInput{
		Command: "printf 'hello' | tr a-z A-Z",
	})
	if err != nil || res.ExitCode != 0 || res.Stdout != "HELLO" {
		t.Fatalf("Shell 管道命令执行失败: res=%+v err=%v", res, err)
	}

	parent := filepath.Dir(base)
	res2, err := RunLocalCommand(context.Background(), base, CommandInput{
		Command: "pwd",
		Cwd:     parent,
	})
	if err != nil || res2.ExitCode != 0 || res2.Stdout == "" {
		t.Fatalf("跨目录命令执行失败: res=%+v err=%v", res2, err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	time.AfterFunc(120*time.Millisecond, cancel)
	res3, err := RunLocalCommand(ctx, base, CommandInput{Command: "sleep", Args: []string{"10"}})
	if err != nil || !res3.Cancelled {
		t.Fatalf("无限制模式取消命令失败: res=%+v err=%v", res3, err)
	}
}
