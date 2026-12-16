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
