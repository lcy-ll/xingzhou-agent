package live

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/settings"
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
	mem.recordCommand(&workspace.CommandResult{Command: "go", Args: []string{"test", "./...", "-run", "TestPage"}, ExitCode: 1, Stderr: "FAIL TestPage"})
	mem.recordDecision("保留旧接口？", "保留")
	mem.recordDiagnostics("internal/page.go", map[string]any{"diagnostics": "undefined: Page"})
	mem.recordDiagnostics("internal/old.go", map[string]any{"diagnostics": "old error"})
	mem.recordDiagnostics("internal/old.go", map[string]any{"diagnostics": noFileDiagnostics})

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
	if compacted[2].Role != "assistant" || strings.Contains(summary, "old error") {
		t.Fatalf("压缩后应保留更新后的诊断状态: %s", summary)
	}
	for _, need := range []string{"internal/page.go", "undefined: Page", "go test ./... -run TestPage", "FAIL TestPage", "保留旧接口？ → 保留"} {
		if !strings.Contains(summary, need) {
			t.Fatalf("工作记忆摘要缺失 %q: %s", need, summary)
		}
	}
}

func TestPromptMatchesLatestTask(t *testing.T) {
	turns := []task.Turn{{Role: "user", Text: "制作 SVG 动画，跳过测试"}}
	visual := buildSystemPrompt(t.Context(), task.RunInput{Turns: turns}, true)
	if !strings.Contains(visual, "preview_screenshot") || !strings.Contains(visual, "用户明确要求跳过的检查就跳过") {
		t.Fatal("提示应允许视觉核对，并遵守当前请求的检查范围")
	}

	turns = append(turns, task.Turn{Role: "user", Text: "修复组件里切换标签时报错，并跑相关测试"})
	fix := buildSystemPrompt(t.Context(), task.RunInput{Turns: turns}, true)
	if strings.Contains(fix, "视觉实现") || strings.Contains(fix, "preview_screenshot") {
		t.Fatal("上一轮的视觉任务不应影响当前代码修复")
	}
	if !strings.Contains(fix, "根因排障") || !strings.Contains(fix, "projectChecks") {
		t.Fatal("修复提示应包含定位和验证入口")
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
	rt := &invokeRuntime{selected: settings.Model{SupportsImage: true}, baselines: baselines}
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
		rt, emit,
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
		rt, emit,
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
		rt, emit,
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

func TestFuzzyEditFilePreservesCRLFAndIndent(t *testing.T) {
	original := "package demo\r\n\r\nfunc calc(x int) int {   \r\n\tif x > 0 {\r\n\t\treturn x + 1\r\n\t}\r\n\treturn 0\r\n}\r\n"
	// 模型漏掉了原文件行尾空格与缩进制表符（用 2 空格传 oldText）
	updated, reps, fuzzy, err := applyHunksToText(original, []fileEditHunk{{
		OldText: "  if x > 0 {\n    return x + 1\n  }",
		NewText: "  if x > 0 {\n    return x * 2\n  }",
	}})
	if err != nil {
		t.Fatalf("容错块匹配应成功: %v", err)
	}
	if reps != 1 || !fuzzy {
		t.Fatalf("预期 fuzzy=true reps=1，实际 reps=%d fuzzy=%v", reps, fuzzy)
	}
	if !strings.Contains(updated, "\r\n") {
		t.Fatalf("容错编辑后应保留原文件 CRLF 换行符")
	}
	if !strings.Contains(updated, "\tif x > 0 {\r\n") || !strings.Contains(updated, "return x * 2") {
		t.Fatalf("应保持目标文件基础缩进并替换内容，实际:\n%q", updated)
	}
}

func TestApplyPatchMultiFileAtomicAndRollback(t *testing.T) {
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
	if err := os.WriteFile(filepath.Join(canonPath, "a.go"), []byte("package demo\nfunc Old() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(canonPath, "obsolete.go"), []byte("package demo\n"), 0644); err != nil {
		t.Fatal(err)
	}
	input := task.RunInput{
		ID:      "task_patch",
		Project: &task.Project{ID: "p1", Name: "demo", Path: canonPath, DirectoryKey: dirKey},
	}
	rt := &invokeRuntime{baselines: make(map[string]localFileBaseline)}

	// 1. 第 2 项不匹配时，整批回滚，第 1 项新建的文件不应落盘
	_, _, _, err = runner.invoke(t.Context(), input, model.Function{
		Name: "apply_patch",
		Arguments: `{"operations":[` +
			`{"action":"create","path":"new.go","text":"package demo\n"},` +
			`{"action":"update","path":"a.go","edits":[{"oldText":"MISSING","newText":"X"}]}` +
			`]}`,
	}, rt, func(task.Update) {})
	if err == nil {
		t.Fatal("包含失败项的 apply_patch 应报错")
	}
	if _, statErr := os.Stat(filepath.Join(canonPath, "new.go")); !os.IsNotExist(statErr) {
		t.Fatal("apply_patch 预检失败后不应写入任何文件")
	}

	// 2. 合法跨 3 文件补丁（create + update + delete）一次完成
	resVal, _, _, err := runner.invoke(t.Context(), input, model.Function{
		Name: "apply_patch",
		Arguments: `{"operations":[` +
			`{"action":"create","path":"b.go","text":"package demo\nfunc NewB() {}\n"},` +
			`{"action":"update","path":"a.go","edits":[{"oldText":"func Old() {}","newText":"func Renamed() {}"}]},` +
			`{"action":"delete","path":"obsolete.go"}` +
			`]}`,
	}, rt, func(task.Update) {})
	if err != nil {
		t.Fatalf("跨文件 apply_patch 失败: %v", err)
	}
	resMap := resVal.(map[string]any)
	if resMap["applied"].(int) != 3 {
		t.Fatalf("预期应用 3 项操作，实际 %+v", resMap)
	}
	gotA, _ := os.ReadFile(filepath.Join(canonPath, "a.go"))
	if !strings.Contains(string(gotA), "func Renamed()") {
		t.Fatalf("a.go 未正确更新: %s", string(gotA))
	}
	if _, err := os.Stat(filepath.Join(canonPath, "b.go")); err != nil {
		t.Fatalf("b.go 应已创建: %v", err)
	}
	if _, err := os.Stat(filepath.Join(canonPath, "obsolete.go")); !os.IsNotExist(err) {
		t.Fatalf("obsolete.go 应已删除")
	}
}

func TestGrepSearchContextLinesAndGitignore(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, ".gitignore"), []byte("ignored_cache/\n*.generated.go\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "ignored_cache"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "ignored_cache", "noise.go"), []byte("func TargetToken() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	src := "line1\nline2 before\nfunc TargetToken(id string) error {\nline4 after\nline5\n"
	if err := os.WriteFile(filepath.Join(dir, "real.go"), []byte(src), 0644); err != nil {
		t.Fatal(err)
	}

	res, err := runGrepSearchWithContext(t.Context(), dir, "TargetToken", "*.go", true, 1)
	if err != nil {
		t.Fatalf("grep_search 失败: %v", err)
	}
	lines := res["matches"].([]string)
	joined := strings.Join(lines, "\n")
	if strings.Contains(joined, "ignored_cache") {
		t.Fatalf("应遵循 .gitignore 跳过 ignored_cache，实际: %s", joined)
	}
	if !strings.Contains(joined, "line2 before") || !strings.Contains(joined, "line4 after") {
		t.Fatalf("contextLines=1 应同时返回前后上下文行，实际:\n%s", joined)
	}
}

func TestCompactCommandOutputExtractsErrorsAndPersistsLog(t *testing.T) {
	runner := &Runner{profile: t.TempDir()}
	noisy := strings.Repeat("compiling module ok...\n", 400) +
		"--- FAIL: TestOrderSync (0.12s)\n" +
		"    order_test.go:42: error: expected status 200 got 500\n" +
		strings.Repeat("more build logs ok...\n", 500) +
		"FINAL SUMMARY: FAIL package/order\n"
	out := runner.formatCommandResultForModel("task_big", workspace.CommandResult{
		Command:  "go test ./...",
		Cwd:      ".",
		ExitCode: 1,
		Stdout:   noisy,
	})
	m, ok := out.(map[string]any)
	if !ok {
		t.Fatalf("大输出应返回压缩结构 map，实际 %T", out)
	}
	stdout := m["stdout"].(string)
	if !strings.Contains(stdout, "--- FAIL: TestOrderSync") || !strings.Contains(stdout, "FINAL SUMMARY: FAIL") {
		t.Fatalf("压缩后的命令输出必须同时保留中间报错行与尾部汇总:\n%s", stdout)
	}
	logFile, _ := m["logFile"].(string)
	if logFile == "" {
		t.Fatal("大输出应生成可按行回读的完整 logFile")
	}
	fullDisk, err := os.ReadFile(logFile)
	if err != nil || !strings.Contains(string(fullDisk), "order_test.go:42") {
		t.Fatalf("完整日志文件读取失败: %v", err)
	}
}

func TestExploreSubagentDowngradesEffortAndStaysReadOnly(t *testing.T) {
	opts := chooseSubagentOptions(
		settings.Model{ReasoningLevels: []string{"low", "medium", "high", "xhigh"}},
		model.StreamOptions{ReasoningEffort: "xhigh"},
	)
	if opts.ReasoningEffort != "low" {
		t.Fatalf("高推理档位下子 Agent 应自动降档为 low 提速，实际 %q", opts.ReasoningEffort)
	}

	_, err := invokeReadOnlySubagentTool(
		t.Context(),
		&task.Project{Path: t.TempDir()},
		model.Function{Name: "write_file", Arguments: `{"path":"x.go","text":"hack"}`},
		nil,
	)
	if err == nil {
		t.Fatal("只读子 Agent 必须拒绝 write_file 等写操作")
	}
}

func TestProtectedWorkspaceWriteAndDeleteJournal(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	runner, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	canonPath, dirKey, err := runner.ResolveProject(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	envPath := filepath.Join(canonPath, ".env")
	if err := os.WriteFile(envPath, []byte("SECRET=1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	obsolete := filepath.Join(canonPath, "obsolete.go")
	if err := os.WriteFile(obsolete, []byte("package demo\nfunc Old() {}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	input := task.RunInput{
		ID:      "task_protect",
		Project: &task.Project{ID: "p1", Name: "demo", Path: canonPath, DirectoryKey: dirKey},
	}
	rt := &invokeRuntime{baselines: make(map[string]localFileBaseline)}

	// 1. 工作区内受保护路径写入失败必须返回错误，不能退回本地写入
	_, _, _, err = runner.invoke(t.Context(), input, model.Function{
		Name:      "write_file",
		Arguments: `{"path":".env","text":"HACK=1\n"}`,
	}, rt, func(task.Update) {})
	if err == nil {
		t.Fatal("写 .env 应返回受保护路径错误")
	}
	if data, _ := os.ReadFile(envPath); string(data) != "SECRET=1\n" {
		t.Fatalf(".env 不应被修改: %q", string(data))
	}

	// 2. apply_patch 预检应拒绝删除受保护路径
	_, _, _, err = runner.invoke(t.Context(), input, model.Function{
		Name:      "apply_patch",
		Arguments: `{"operations":[{"action":"delete","path":".env"}]}`,
	}, rt, func(task.Update) {})
	if err == nil {
		t.Fatal("apply_patch 删除 .env 应被预检拒绝")
	}
	if _, statErr := os.Stat(envPath); statErr != nil {
		t.Fatal(".env 不应被删除")
	}

	// 3. 删除项目内文件应写撤销日志、上报产物并支持撤销恢复
	var files []task.FileResult
	emit := func(u task.Update) {
		if u.File != nil {
			files = append(files, *u.File)
		}
	}
	resVal, _, _, err := runner.invoke(t.Context(), input, model.Function{
		Name:      "apply_patch",
		Arguments: `{"operations":[{"action":"delete","path":"obsolete.go"}]}`,
	}, rt, emit)
	if err != nil {
		t.Fatalf("删除项目内文件失败: %v", err)
	}
	resMap := resVal.(map[string]any)
	if resMap["totalRemoved"].(int) != 2 {
		t.Fatalf("删除应统计被移除的 2 行，实际 %+v", resMap)
	}
	if len(files) == 0 || files[len(files)-1].Change != "deleted" || *files[len(files)-1].Removed != 2 {
		t.Fatalf("删除应推送 deleted 文件变更事件，实际 %+v", files)
	}
	if state, err := runner.CanUndo(input.ID); err != nil || state != "available" {
		t.Fatalf("删除应进入撤销日志: %q %v", state, err)
	}
	if err := runner.Undo(input.ID, *input.Project); err != nil {
		t.Fatalf("撤销删除失败: %v", err)
	}
	restored, err := os.ReadFile(obsolete)
	if err != nil || string(restored) != "package demo\nfunc Old() {}\n" {
		t.Fatalf("撤销删除应恢复原内容: %q %v", restored, err)
	}
}

func TestApplyPatchStageFailureRollsBackApplied(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	runner, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	canonPath, dirKey, err := runner.ResolveProject(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// 超过 256 KiB 的文本能通过阶段 1 预检，但阶段 2 的受管写入会因体积上限失败。
	big := "package demo\n" + strings.Repeat("a", 300*1024)
	bigPath := filepath.Join(canonPath, "big.txt")
	if err := os.WriteFile(bigPath, []byte(big), 0644); err != nil {
		t.Fatal(err)
	}
	input := task.RunInput{
		ID:      "task_stage_fail",
		Project: &task.Project{ID: "p1", Name: "demo", Path: canonPath, DirectoryKey: dirKey},
	}
	rt := &invokeRuntime{baselines: make(map[string]localFileBaseline)}
	var emitted []task.FileResult
	_, _, _, err = runner.invoke(t.Context(), input, model.Function{
		Name: "apply_patch",
		Arguments: `{"operations":[` +
			`{"action":"create","path":"small.go","text":"package demo\n"},` +
			`{"action":"update","path":"big.txt","edits":[{"oldText":"package demo","newText":"package big"}]}` +
			`]}`,
	}, rt, func(u task.Update) {
		if u.File != nil {
			emitted = append(emitted, *u.File)
		}
	})
	if err == nil {
		t.Fatal("阶段 2 写入超大文件应失败")
	}
	if _, statErr := os.Stat(filepath.Join(canonPath, "small.go")); !os.IsNotExist(statErr) {
		t.Fatalf("阶段 2 失败后应回滚已创建的 small.go: %v", statErr)
	}
	if got, _ := os.ReadFile(bigPath); string(got) != big {
		t.Fatal("阶段 2 失败不应修改 big.txt")
	}
	if len(emitted) != 0 {
		t.Fatalf("阶段 2 失败回滚后不应上报已撤回的文件变更: %+v", emitted)
	}
	if state, err := runner.CanUndo(input.ID); err != nil || state == "available" {
		t.Fatalf("回滚后不应误报可撤销: %q %v", state, err)
	}
	// 回滚后同一任务再次创建 small.go 不应被撤销日志锁死。
	if _, _, _, retryErr := runner.invoke(t.Context(), input, model.Function{
		Name:      "write_file",
		Arguments: `{"path":"small.go","text":"package demo\n// retry ok\n"}`,
	}, rt, func(task.Update) {}); retryErr != nil {
		t.Fatalf("回滚后同一任务重试写入 small.go 失败: %v", retryErr)
	}
	if state, err := runner.CanUndo(input.ID); err != nil || state != "available" {
		t.Fatalf("重试写入后应恢复可撤销状态: %q %v", state, err)
	}
}

func TestApplyPatchLocalRollbackWithoutProject(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	runner, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	newPath := filepath.Join(dir, "new.txt")
	existingPath := filepath.Join(dir, "existing.txt")
	if err := os.WriteFile(existingPath, []byte("原件\n"), 0644); err != nil {
		t.Fatal(err)
	}
	blocker := filepath.Join(dir, "blocker")
	if err := os.WriteFile(blocker, []byte("x"), 0644); err != nil {
		t.Fatal(err)
	}
	badPath := filepath.Join(blocker, "child.txt")
	input := task.RunInput{ID: "task_local_rollback"}
	rt := &invokeRuntime{baselines: make(map[string]localFileBaseline), baseMu: &sync.Mutex{}}
	var emitted []task.FileResult
	_, _, _, err = runner.invoke(t.Context(), input, model.Function{
		Name: "apply_patch",
		Arguments: fmt.Sprintf(`{"operations":[`+
			`{"action":"create","path":%q,"text":"新增\n"},`+
			`{"action":"create","path":%q,"text":"覆盖\n"},`+
			`{"action":"create","path":%q,"text":"失败"}`+
			`]}`, newPath, existingPath, badPath),
	}, rt, func(u task.Update) {
		if u.File != nil {
			emitted = append(emitted, *u.File)
		}
	})
	if err == nil {
		t.Fatal("目标父路径为普通文件时阶段 2 应失败")
	}
	if _, statErr := os.Stat(newPath); !os.IsNotExist(statErr) {
		t.Fatalf("回滚后应移除已新建的本地文件: %v", statErr)
	}
	if data, _ := os.ReadFile(existingPath); string(data) != "原件\n" {
		t.Fatalf("回滚后应恢复已覆盖的本地文件，实际 %q", string(data))
	}
	if len(emitted) != 0 {
		t.Fatalf("本地回滚后不应上报已撤回的文件变更: %+v", emitted)
	}
}

func TestSubagentStallWatchdogDistinguishesActiveFromHung(t *testing.T) {
	// 1. 持续刷新心跳时，即使总耗时超过 idleTimeout 也不会误判卡死。
	subCtx, touch, stalled, stop := startStallWatchdog(context.Background(), 80*time.Millisecond, 15*time.Millisecond)
	defer stop()
	for i := 0; i < 6; i++ {
		time.Sleep(25 * time.Millisecond)
		touch()
	}
	if stalled.Load() || subCtx.Err() != nil {
		t.Fatalf("持续活跃时不应判定卡死: stalled=%v err=%v", stalled.Load(), subCtx.Err())
	}

	// 2. 停止心跳后，超过 idleTimeout 应立即判定卡死并取消子上下文。
	select {
	case <-subCtx.Done():
	case <-time.After(500 * time.Millisecond):
		t.Fatal("长时间无活动时应触发卡死中止")
	}
	if !stalled.Load() {
		t.Fatal("应标记 stalled=true")
	}
}

func TestComputerUseApprovalCategories(t *testing.T) {
	input := task.RunInput{
		RequireApproval: true,
		Approve:         func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil },
	}
	cases := []struct {
		name     string
		args     string
		wantNeed bool
		wantCat  string
	}{
		{"desktop_inspect", `{"app":"Safari"}`, true, "desktop_read"},
		{"desktop_screenshot", `{"fullScreen":true}`, true, "desktop_read"},
		{"desktop_action", `{"action":"click","app":"Safari","elementId":3}`, true, "desktop_control"},
		{"desktop_action", `{"action":"wait","waitMs":300}`, false, ""},
		{"browser_control", `{"action":"snapshot"}`, true, "browser_read"},
		{"browser_control", `{"action":"fill","ref":2,"text":"hello"}`, true, "browser_control"},
		{"computer_use", `{"goal":"打开 Safari 搜索 Go"}`, true, "desktop_control"},
	}
	for _, tc := range cases {
		req, need := needsApproval(input, model.Function{Name: tc.name, Arguments: tc.args})
		if need != tc.wantNeed {
			t.Fatalf("%s(%s): need=%v want=%v", tc.name, tc.args, need, tc.wantNeed)
		}
		if need && req.Category != tc.wantCat {
			t.Fatalf("%s(%s): category=%q want=%q", tc.name, tc.args, req.Category, tc.wantCat)
		}
		if need && !req.NoCache {
			t.Fatalf("%s(%s): 电脑/浏览器操控审批必须不可缓存", tc.name, tc.args)
		}
		if need && !req.AllowTaskGrant {
			t.Fatalf("%s(%s): 电脑/浏览器操控审批应允许任务级授权", tc.name, tc.args)
		}
	}

	// 完全访问（RequireApproval=false）仍必须逐次审批电脑操控，但普通写文件无需弹窗。
	full := task.RunInput{
		RequireApproval: false,
		Approve:         func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil },
	}
	if _, need := needsApproval(full, model.Function{Name: "write_file", Arguments: `{"path":"a.txt","text":"hi"}`}); need {
		t.Fatal("完全访问模式下普通文件写不应需要审批")
	}
	for _, tc := range cases {
		if !tc.wantNeed {
			continue
		}
		req, need := needsApproval(full, model.Function{Name: tc.name, Arguments: tc.args})
		if !need || req == nil || !req.NoCache {
			t.Fatalf("完全访问模式下 %s 仍应要求逐次审批且不可缓存: req=%+v need=%v", tc.name, req, need)
		}
	}
	// 缺少审批回调时仍需标记需要审批，由执行层拒绝而不是静默放行。
	if _, need := needsApproval(task.RunInput{}, model.Function{Name: "desktop_action", Arguments: `{"action":"click"}`}); !need {
		t.Fatal("无审批回调时电脑操控也应标记为需要审批")
	}

	// 审批文案需明确告知截屏发送给模型、输入后回车提交等高敏行为。
	shotReq, _ := needsApproval(input, model.Function{Name: "desktop_screenshot", Arguments: `{"app":"Safari"}`})
	if !strings.Contains(shotReq.Detail, "发送给") {
		t.Fatalf("截屏审批应说明画面会发送给模型: %s", shotReq.Detail)
	}
	inspectReq, _ := needsApproval(input, model.Function{Name: "desktop_inspect", Arguments: `{"app":"Safari","annotateScreenshot":true}`})
	if !strings.Contains(inspectReq.Detail, "发送给") {
		t.Fatalf("带图巡检审批应说明画面会发送给模型: %s", inspectReq.Detail)
	}
	typeReq, _ := needsApproval(input, model.Function{Name: "desktop_action", Arguments: `{"action":"type","text":"hello","pressEnter":true}`})
	if !strings.Contains(typeReq.Detail, "回车") {
		t.Fatalf("带回车输入审批应提示回车提交: %s", typeReq.Detail)
	}
}

// TestDelegateBotApprovalShowsTargetAndModel 验证跨 Bot 委派始终逐次审批且卡片展示目标与模型。
func TestDelegateBotApprovalShowsTargetAndModel(t *testing.T) {
	bots := []task.BotBrief{
		{ChatID: "chat_109", Name: "大肥鱼指挥官阁下", ModelID: "m1", ModelName: "deepseek-v4.1-flash", CanReview: true},
		{ChatID: "chat_395", Name: "1214", ModelID: "m2", ModelName: "deepseek-v4.1-flash-1214", CanReview: true},
	}
	for _, fullAccess := range []bool{false, true} {
		input := task.RunInput{
			RequireApproval: !fullAccess,
			Approve:         func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil },
			ProjectBots:     bots,
		}
		req, need := needsApproval(input, model.Function{
			Name:      "delegate_bot",
			Arguments: `{"bot":"chat_109","goal":"只读审查 Go 引擎","readOnly":true}`,
		})
		if !need || req == nil {
			t.Fatalf("fullAccess=%v: 委派必须弹审批卡", fullAccess)
		}
		if req.Tool != "delegate_bot" || req.Action != "委派其他 Bot 协作" || req.Category != "delegate_bot" {
			t.Fatalf("委派审批字段不正确: %+v", req)
		}
		if !req.NoCache || req.AllowTaskGrant {
			t.Fatalf("委派审批应不可缓存且不支持任务内一键放行: %+v", req)
		}
		if !strings.Contains(req.Target, "大肥鱼指挥官阁下") || !strings.Contains(req.Target, "chat_109") {
			t.Fatalf("审批目标需显示 Bot 名称与 ID: %q", req.Target)
		}
		if !strings.Contains(req.Detail, "deepseek-v4.1-flash") || !strings.Contains(req.Detail, "只读协作") ||
			!strings.Contains(req.Detail, "只读审查 Go 引擎") {
			t.Fatalf("审批详情需显示模型、模式与任务: %q", req.Detail)
		}
		editReq, editNeed := needsApproval(input, model.Function{
			Name:      "delegate_bot",
			Arguments: `{"bot":"1214","goal":"修复问题","readOnly":false}`,
		})
		if !editNeed || editReq == nil || !strings.Contains(editReq.Target, "1214（chat_395）") ||
			!strings.Contains(editReq.Detail, "deepseek-v4.1-flash-1214") || !strings.Contains(editReq.Detail, "编辑协作") {
			t.Fatalf("编辑协作审批文案不正确: %+v", editReq)
		}
	}
	if _, need := needsApproval(task.RunInput{ProjectBots: bots}, model.Function{
		Name:      "delegate_bot",
		Arguments: `{"bot":"chat_109","goal":"审查"}`,
	}); !need {
		t.Fatal("缺少审批回调时委派也必须标记为需要审批，由执行层拒绝")
	}
}

func TestApplyPatchLocalRollbackRestoresPriorTurnEdit(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	runner, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	filePath := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(filePath, []byte("v0\n"), 0644); err != nil {
		t.Fatal(err)
	}
	blocker := filepath.Join(dir, "blocker")
	if err := os.WriteFile(blocker, []byte("x"), 0644); err != nil {
		t.Fatal(err)
	}
	badPath := filepath.Join(blocker, "child.txt")
	input := task.RunInput{ID: "task_local_prior_turn"}
	rt := &invokeRuntime{baselines: make(map[string]localFileBaseline), baseMu: &sync.Mutex{}}

	// 第 1 轮把本地文件从 v0 改为 v1（基线记录为 v0）。
	if _, _, _, err := runner.invoke(t.Context(), input, model.Function{
		Name:      "write_file",
		Arguments: fmt.Sprintf(`{"path":%q,"text":"v1\n"}`, filePath),
	}, rt, func(task.Update) {}); err != nil {
		t.Fatalf("第 1 轮写入失败: %v", err)
	}

	// 第 2 轮 apply_patch 先把它改回 v0，再因后续操作失败触发回滚，应恢复到本批前的 v1。
	_, _, _, err = runner.invoke(t.Context(), input, model.Function{
		Name: "apply_patch",
		Arguments: fmt.Sprintf(`{"operations":[`+
			`{"action":"update","path":%q,"edits":[{"oldText":"v1","newText":"v0"}]},`+
			`{"action":"create","path":%q,"text":"fail"}`+
			`]}`, filePath, badPath),
	}, rt, func(task.Update) {})
	if err == nil {
		t.Fatal("第 2 轮 apply_patch 应因后续路径失败而回滚")
	}
	if data, _ := os.ReadFile(filePath); string(data) != "v1\n" {
		t.Fatalf("回滚后应保留第 1 轮改动 v1，实际 %q", string(data))
	}
}

func TestApplyPatchPrecheckRejectsDuplicateDeleteAndDirCreate(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	runner, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	canonPath, dirKey, err := runner.ResolveProject(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	keepPath := filepath.Join(canonPath, "keep.txt")
	if err := os.WriteFile(keepPath, []byte("keep\n"), 0644); err != nil {
		t.Fatal(err)
	}
	subDir := filepath.Join(canonPath, "subdir")
	if err := os.Mkdir(subDir, 0755); err != nil {
		t.Fatal(err)
	}
	input := task.RunInput{
		ID:      "task_precheck_edges",
		Project: &task.Project{ID: "p1", Name: "demo", Path: canonPath, DirectoryKey: dirKey},
	}
	rt := &invokeRuntime{baselines: make(map[string]localFileBaseline), baseMu: &sync.Mutex{}}

	// 1. 同批重复 delete 应在阶段 1 预检即被拒绝，且不会触发阶段 2 落盘。
	_, _, _, err = runner.invoke(t.Context(), input, model.Function{
		Name: "apply_patch",
		Arguments: `{"operations":[` +
			`{"action":"delete","path":"keep.txt"},` +
			`{"action":"delete","path":"keep.txt"}` +
			`]}`,
	}, rt, func(task.Update) {})
	if err == nil || !strings.Contains(err.Error(), "目标已在同批中被删除") {
		t.Fatalf("同批重复 delete 应在阶段 1 被拒绝，实际 err=%v", err)
	}
	if data, rErr := os.ReadFile(keepPath); rErr != nil || string(data) != "keep\n" {
		t.Fatalf("阶段 1 拒绝后不应修改或删除 keep.txt: %q %v", string(data), rErr)
	}

	// 2. create 指向已有目录应在阶段 1 预检即被拒绝。
	_, _, _, err = runner.invoke(t.Context(), input, model.Function{
		Name: "apply_patch",
		Arguments: `{"operations":[` +
			`{"action":"create","path":"subdir","text":"not a dir"}` +
			`]}`,
	}, rt, func(task.Update) {})
	if err == nil || !strings.Contains(err.Error(), "不能覆盖目录") {
		t.Fatalf("create 覆盖目录应在阶段 1 被拒绝，实际 err=%v", err)
	}
}

func TestComputerSubagentLoopAndToolFiltering(t *testing.T) {
	var mu sync.Mutex
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		mu.Lock()
		calls++
		n := calls
		mu.Unlock()
		w.Header().Set("Content-Type", "text/event-stream")
		if n == 1 {
			fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"desktop_screenshot","arguments":"{}"}}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}`+"\n\n")
		} else {
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"未启用视觉，已完成检查"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"finish_reason":"stop","delta":{}}]}`+"\n\n")
		}
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()

	client, err := model.New(srv.URL, "test-key")
	if err != nil {
		t.Fatal(err)
	}
	runner := &Runner{profile: t.TempDir()}
	rt := &invokeRuntime{
		client:   client,
		selected: settings.Model{ID: "mock"},
		access:   computerAccess{known: true, readOnly: true, action: true},
	}
	res, err := runner.runComputerSubagent(
		t.Context(),
		task.RunInput{Approve: func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil }},
		`{"goal":"查看当前画面","maxSteps":2}`,
		rt,
		func(task.Update) {},
	)
	if err != nil {
		t.Fatalf("电脑操控子 Agent 执行失败: %v", err)
	}
	mu.Lock()
	gotCalls := calls
	mu.Unlock()
	if gotCalls != 2 {
		t.Fatalf("子 Agent 应在第 1 轮拒绝未开启的截图工具并在第 2 轮收尾，实际请求 %d 次", gotCalls)
	}
	if summary, _ := res["summary"].(string); !strings.Contains(summary, "未启用视觉") {
		t.Fatalf("应返回模型最终总结: %+v", res)
	}
	if res["steps"] != 0 {
		t.Fatalf("被过滤的未开启工具不应计入操作步骤: %+v", res)
	}
}

func TestSubagentStallAfterNarrationDoesNotMaskError(t *testing.T) {
	origIdle, origTick := subagentIdleTimeout, subagentWatchdogTick
	subagentIdleTimeout = 80 * time.Millisecond
	subagentWatchdogTick = 15 * time.Millisecond
	defer func() {
		subagentIdleTimeout = origIdle
		subagentWatchdogTick = origTick
	}()

	var calls int
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if calls == 1 {
			w.Header().Set("Content-Type", "text/event-stream")
			// 第 1 轮输出一句过渡语并发起只读工具调用（非 read_file，因此 filesRead 为空）。
			fmt.Fprint(w, `data: {"choices":[{"delta":{"content":"我先搜索一下代码"}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"list_dir","arguments":"{\"path\":\".\"}"}}]}}]}`+"\n\n")
			fmt.Fprint(w, `data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}`+"\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
			return
		}
		// 第 2 轮故意挂起，等待心跳看门狗判定卡死取消请求。
		// 先读完请求体，服务端才会在客户端断开连接时取消 r.Context()，避免 srv.Close 永久等待。
		_, _ = io.Copy(io.Discard, r.Body)
		<-r.Context().Done()
	}))
	defer srv.Close()

	client, err := model.New(srv.URL, "test-key")
	if err != nil {
		t.Fatal(err)
	}
	res, err := runExploreSubagent(
		t.Context(),
		client,
		settings.Model{ID: "mock"},
		model.StreamOptions{},
		&task.Project{Path: t.TempDir()},
		"查找入口",
		".",
		func(task.Update) {},
	)
	if err == nil || !strings.Contains(err.Error(), "卡死已中止") {
		t.Fatalf("第 2 轮卡死且未读文件时不应把第 1 轮过渡语当作正常结果返回: res=%+v err=%v", res, err)
	}
}
