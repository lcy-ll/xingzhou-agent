package live

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/storage"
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
	mem := newWorkingMemory()
	mem.recordRead("internal/page.go")
	mem.recordModify("internal/page.go", "modified +5 -2")
	mem.recordCommand(&workspace.CommandResult{Command: "go test ./...", ExitCode: 1, Stderr: "FAIL TestPage"})

	bigOutput := strings.Repeat("日志行测试内容1234567890\n", 1800)
	msgs := []model.Message{
		{Role: "system", Content: "系统提示"},
		{Role: "user", Content: "之前的任务"},
		{Role: "assistant", Content: "之前的回复"},
		{Role: "user", Content: "修复分页 bug 并补单测，保留文件格式"},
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

	compacted, turnStart := compactConversation(msgs, nil, 20000, 3, mem)
	if turnStart != 1 || compacted[turnStart].Role != "user" ||
		compacted[turnStart].Content != msgs[3].Content {
		t.Fatal("压缩后丢失了当前用户指令")
	}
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
	if compacted[2].Role != "assistant" || !strings.Contains(summary, "internal/page.go") || !strings.Contains(summary, "FAIL TestPage") {
		t.Fatalf("工作记忆摘要缺失关键信息: %s", summary)
	}
}

func TestAdaptiveSkillPlaybooksAndTestOptOut(t *testing.T) {
	visualNoTestInput := task.RunInput{
		Turns: []task.Turn{
			{Role: "user", Text: "创建一个HTML，内容是SVG绘制一个鹈鹕骑自行车的2D动画，你不需要任何测试"},
		},
	}
	prompt := buildSystemPrompt(t.Context(), visualNoTestInput, true)
	if !strings.Contains(prompt, "极速免测直出") {
		t.Fatalf("免测指令应激活极速免测直出规则:\n%s", prompt)
	}
	if !strings.Contains(prompt, "三层景深构图") || !strings.Contains(prompt, "2-bone IK") {
		t.Fatalf("SVG/HTML 任务应自动挂载视觉美学与物理动效规范:\n%s", prompt)
	}
	if strings.Contains(prompt, "按需视觉核验") {
		t.Fatalf("用户明确跳过测试时不应再引导模型调用截图核验")
	}

	backendBugInput := task.RunInput{
		Turns: []task.Turn{
			{Role: "user", Text: "排查 internal/task/runs.go 里的锁竞争 bug 并修复"},
		},
	}
	backendPrompt := buildSystemPrompt(t.Context(), backendBugInput, true)
	if !strings.Contains(backendPrompt, "根因排障") {
		t.Fatalf("排障任务应自动挂载根因排障规范")
	}
	if strings.Contains(backendPrompt, "三层景深构图") {
		t.Fatalf("纯后端排障任务不应注入无关的 SVG 美术规范")
	}
}

func TestMultiEditAtomicAndCumulativeDiffWithAbsolutePath(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	runner, err := New(db)
	if err != nil {
		t.Fatal(err)
	}

	projDir := t.TempDir()
	canonPath, dirKey, err := runner.ResolveProject(projDir)
	if err != nil {
		t.Fatal(err)
	}
	input := task.RunInput{
		ID:      "task_pelican",
		Project: &task.Project{ID: "proj_1", Name: "log", Path: canonPath, DirectoryKey: dirKey},
	}
	baselines := make(map[string]localFileBaseline)
	absTarget := filepath.Join(canonPath, "pelican-bike.html")

	var latestTaskFile *task.FileResult
	emit := func(u task.Update) {
		if u.File != nil {
			copied := *u.File
			latestTaskFile = &copied
		}
	}

	// 1. 使用项目内绝对路径创建 4 行新文件
	initialHTML := "<h1>Pelican</h1>\n<svg>\n  <circle r=\"10\"/>\n</svg>\n"
	_, _, step1, err := runner.invoke(
		t.Context(), input,
		model.Function{
			Name:      "write_file",
			Arguments: `{"path":"` + absTarget + `","text":"<h1>Pelican</h1>\n<svg>\n  <circle r=\"10\"/>\n</svg>\n"}`,
		},
		nil, true, baselines, nil, emit,
	)
	if err != nil {
		t.Fatalf("write_file 失败: %v", err)
	}
	if step1 == nil || *step1.Added != 4 || *step1.Removed != 0 {
		t.Fatalf("首步写入统计应为 +4 -0，实际: %+v", step1)
	}

	// 2. 批量编辑若第 2 处不匹配，应整体原子回滚不修改磁盘文件
	_, _, _, err = runner.invoke(
		t.Context(), input,
		model.Function{
			Name:      "edit_file",
			Arguments: `{"path":"` + absTarget + `","edits":[{"oldText":"Pelican","newText":"Golden Pelican"},{"oldText":"NOT_EXIST","newText":"X"}]}`,
		},
		nil, true, baselines, nil, emit,
	)
	if err == nil {
		t.Fatal("包含不匹配项的批量编辑应返回错误")
	}
	diskAfterFail, _ := os.ReadFile(absTarget)
	if string(diskAfterFail) != initialHTML {
		t.Fatalf("失败的批量编辑不应污染磁盘文件，当前内容: %q", string(diskAfterFail))
	}

	// 3. 单次批量修改 2 处：单步 stepFile 应为 +2 -2，但任务累计 FileResult 仍应为 created +4 -0 且支持撤销
	_, _, step2, err := runner.invoke(
		t.Context(), input,
		model.Function{
			Name:      "edit_file",
			Arguments: `{"path":"` + absTarget + `","edits":[{"oldText":"<h1>Pelican</h1>","newText":"<h1>海风骑行</h1>"},{"oldText":"<circle r=\"10\"/>","newText":"<circle r=\"24\"/>"}]}`,
		},
		nil, true, baselines, nil, emit,
	)
	if err != nil {
		t.Fatalf("批量 edit_file 失败: %v", err)
	}
	if step2 == nil || *step2.Added != 2 || *step2.Removed != 2 {
		t.Fatalf("局部编辑步骤统计应为 +2 -2，实际: %+v", step2)
	}
	if latestTaskFile == nil || latestTaskFile.Change != "created" || *latestTaskFile.Added != 4 || *latestTaskFile.Removed != 0 {
		t.Fatalf("任务级汇总应保持完整新建统计 created +4 -0（不能被局部 +2 -2 覆盖），实际: %+v", latestTaskFile)
	}
	undoState, err := runner.CanUndo(input.ID)
	if err != nil || undoState != "available" {
		t.Fatalf("项目内绝对路径写入也应进入可撤销日志，实际: %q %v", undoState, err)
	}
	if err := runner.Undo(input.ID, *input.Project); err != nil {
		t.Fatalf("撤销失败: %v", err)
	}
	if _, err := os.Stat(absTarget); !os.IsNotExist(err) {
		t.Fatalf("撤销后新建文件应被移除，实际 err=%v", err)
	}
}
