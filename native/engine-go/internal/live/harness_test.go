package live

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

func TestGitStatusAndDiffTools(t *testing.T) {
	nonRepo := t.TempDir()
	res, err := runGitStatus(t.Context(), nonRepo)
	if err != nil {
		t.Fatalf("非 Git 目录不应报错: %v", err)
	}
	if isRepo, _ := res["isGitRepo"].(bool); isRepo {
		t.Fatalf("临时空目录不应识别为 Git 仓库")
	}

	repo := t.TempDir()
	runGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		cmd.Env = append(os.Environ(),
			"GIT_AUTHOR_NAME=Tester",
			"GIT_AUTHOR_EMAIL=test@example.com",
			"GIT_COMMITTER_NAME=Tester",
			"GIT_COMMITTER_EMAIL=test@example.com",
		)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
		}
	}
	runGit("init")
	if err := os.WriteFile(filepath.Join(repo, "app.go"), []byte("package main\nfunc main() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	runGit("add", "app.go")
	runGit("commit", "-m", "init")

	if err := os.WriteFile(filepath.Join(repo, "app.go"), []byte("package main\nfunc main() { println(1) }\n"), 0644); err != nil {
		t.Fatal(err)
	}
	statusRes, err := runGitStatus(t.Context(), repo)
	if err != nil {
		t.Fatalf("runGitStatus 失败: %v", err)
	}
	if isRepo, _ := statusRes["isGitRepo"].(bool); !isRepo {
		t.Fatalf("应识别为 Git 仓库: %#v", statusRes)
	}
	if dirtyCount, _ := statusRes["dirtyCount"].(int); dirtyCount != 1 {
		t.Fatalf("应检测到 1 个改动文件，实际: %#v", statusRes)
	}

	diffRes, err := runGitDiff(t.Context(), repo, "app.go", false)
	if err != nil {
		t.Fatalf("runGitDiff 失败: %v", err)
	}
	diffText, _ := diffRes["diff"].(string)
	if !strings.Contains(diffText, "println(1)") {
		t.Fatalf("git_diff 未包含预期改动: %s", diffText)
	}
}

func TestCompactConversationPreservesToolPairsAndMemory(t *testing.T) {
	mem := newWorkingMemory([]task.Turn{{Role: "user", Text: "修复分页 bug 并补单测"}})
	mem.recordRead("internal/page.go")
	mem.recordModify("internal/page.go", "modified +5 -2")
	mem.recordCommand(&workspace.CommandResult{Command: "go test ./...", ExitCode: 1, Stderr: "FAIL TestPage"})

	bigOutput := strings.Repeat("日志行测试内容1234567890\n", 1800)
	msgs := []model.Message{
		{Role: "system", Content: "系统提示"},
		{Role: "user", Content: "修复分页 bug 并补单测"},
	}
	for i := 0; i < 6; i++ {
		callID := "c_" + string(rune('a'+i))
		msgs = append(msgs,
			model.Message{
				Role:  "assistant",
				Calls: []model.Call{{ID: callID, Type: "function", Function: model.Function{Name: "read_file", Arguments: `{"path":"a.go"}`}}},
			},
			model.Message{Role: "tool", CallID: callID, Content: bigOutput},
		)
	}

	compacted := compactConversation(msgs, nil, 20000, mem)
	if len(compacted) >= len(msgs) {
		t.Fatalf("超过上下文阈值后应折叠早期轮次: before=%d after=%d", len(msgs), len(compacted))
	}
	// 验证不会产生孤立的 tool 消息（前一条不是带 Calls 的 assistant）
	for i, m := range compacted {
		if m.Role == "tool" {
			if i == 0 || compacted[i-1].Role != "assistant" || len(compacted[i-1].Calls) == 0 {
				t.Fatalf("压缩破坏了 assistant(tool_calls) -> tool 配对，位置 %d", i)
			}
		}
	}
	summary, _ := compacted[2].Content.(string)
	if !strings.Contains(summary, "修复分页 bug") || !strings.Contains(summary, "internal/page.go") || !strings.Contains(summary, "FAIL TestPage") {
		t.Fatalf("工作记忆摘要缺失关键信息: %s", summary)
	}
}

func TestVerificationGate(t *testing.T) {
	goProjectDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(goProjectDir, "go.mod"), []byte("module demo\n"), 0644); err != nil {
		t.Fatal(err)
	}
	proj := &task.Project{Path: goProjectDir}

	// 1. 修改 .go 代码但未运行验证 -> 触发一次验收提醒
	g := newVerificationGate([]task.Turn{{Role: "user", Text: "修复逻辑"}})
	g.recordFile("main.go")
	nudge, ok := g.check(proj, false)
	if !ok || !strings.Contains(nudge, "main.go") {
		t.Fatalf("修改代码未验证时应触发验收提醒，实际: ok=%v nudge=%q", ok, nudge)
	}
	// 第二次不再重复死循环提醒
	if _, ok2 := g.check(proj, false); ok2 {
		t.Fatalf("未失败场景不应反复提醒")
	}

	// 2. 运行测试失败 -> 触发失败修复提醒；修复后运行成功 -> 放行
	g2 := newVerificationGate([]task.Turn{{Role: "user", Text: "修单测"}})
	g2.recordFile("main.go")
	g2.recordCommand(&workspace.CommandResult{Command: "go test ./...", ExitCode: 1, Stderr: "expected 2 got 1"})
	nudge2, ok := g2.check(proj, false)
	if !ok || !strings.Contains(nudge2, "expected 2 got 1") {
		t.Fatalf("测试失败后应触发带错误摘录的提醒，实际: ok=%v nudge=%q", ok, nudge2)
	}
	g2.recordCommand(&workspace.CommandResult{Command: "go test ./...", ExitCode: 0})
	if _, stillBlocked := g2.check(proj, false); stillBlocked {
		t.Fatalf("验证通过后应直接放行")
	}

	// 3. 修改普通 .txt 文件或用户明确要求不需要测试 -> 不触发
	g3 := newVerificationGate([]task.Turn{{Role: "user", Text: "写个文档"}})
	g3.recordFile("demo.txt")
	if _, ok := g3.check(proj, false); ok {
		t.Fatalf("普通文本文件不应触发代码验证门禁")
	}
	g4 := newVerificationGate([]task.Turn{{Role: "user", Text: "直接改完，不需要任何测试"}})
	g4.recordFile("main.go")
	if _, ok := g4.check(proj, false); ok {
		t.Fatalf("用户明确跳过测试时应尊重用户指令")
	}
}
