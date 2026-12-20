package geminidock

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/task"
)

func TestCleanResultStripsDone(t *testing.T) {
	got := cleanResult("## 总结\n改了 A 文件\n\nDONE\n")
	if got != "## 总结\n改了 A 文件" {
		t.Fatalf("cleanResult = %q", got)
	}
}

func TestRunDispatchesViaCLIAndEmitsResult(t *testing.T) {
	dir := t.TempDir()
	resultPath := filepath.Join(dir, "result.md")
	briefCopy := filepath.Join(dir, "brief-copy.md")
	if err := os.WriteFile(resultPath, []byte("已完成单元测试补充\nDONE\n"), 0644); err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "gemini-app-run")
	body := "#!/bin/sh\n" +
		"brief=\"\"\n" +
		"while [ $# -gt 0 ]; do\n" +
		"  case \"$1\" in --brief) shift; brief=\"$1\";; esac\n" +
		"  shift\n" +
		"done\n" +
		"cp \"$brief\" \"$BRIEF_COPY\"\n" +
		"echo '[gemini-app-run] 任务完成' >&2\n" +
		"echo \"$RESULT_PATH\"\n"
	if err := os.WriteFile(script, []byte(body), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GEMINI_APP_RUN_BIN", script)
	t.Setenv("RESULT_PATH", resultPath)
	t.Setenv("BRIEF_COPY", briefCopy)

	var updates []task.Update
	err := Run(context.Background(), task.RunInput{
		Project: &task.Project{Path: dir},
		Turns: []task.Turn{
			{Role: "user", Text: "之前的问题"},
			{Role: "assistant", Text: "之前的回答"},
			{Role: "user", Text: "给 history.go 补单元测试"},
		},
	}, func(update task.Update) { updates = append(updates, update) })
	if err != nil {
		t.Fatalf("Run error: %v", err)
	}
	brief, err := os.ReadFile(briefCopy)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(brief), "给 history.go 补单元测试") || !strings.Contains(string(brief), "之前的回答") {
		t.Fatalf("brief 缺少上下文或任务：%s", string(brief))
	}
	var finalText string
	for _, update := range updates {
		if update.Text != "" {
			finalText += update.Text
		}
	}
	if finalText != "已完成单元测试补充" {
		t.Fatalf("最终文本 = %q", finalText)
	}
}

func TestRunMapsExitCodeHint(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "gemini-app-run")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho '屏幕锁定无法访问窗口' >&2\nexit 11\n"), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GEMINI_APP_RUN_BIN", script)
	err := Run(context.Background(), task.RunInput{
		Project: &task.Project{Path: dir},
		Turns:   []task.Turn{{Role: "user", Text: "做点事"}},
	}, func(task.Update) {})
	var protocol *task.Error
	if !errors.As(err, &protocol) || !strings.Contains(protocol.Message, "屏幕已锁定") {
		t.Fatalf("err = %v", err)
	}
}

func TestRunRequiresProject(t *testing.T) {
	err := Run(context.Background(), task.RunInput{Turns: []task.Turn{{Role: "user", Text: "x"}}}, func(task.Update) {})
	var protocol *task.Error
	if !errors.As(err, &protocol) || protocol.Code != "project_required" {
		t.Fatalf("err = %v", err)
	}
}
