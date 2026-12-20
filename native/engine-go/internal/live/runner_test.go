package live

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

func TestCompactStaleToolResults(t *testing.T) {
	big := strings.Repeat("甲", 4500)
	msgs := []model.Message{{Role: "system", Content: "sys"}}
	for i := 0; i < 10; i++ {
		msgs = append(msgs, model.Message{Role: "tool", CallID: "c", Content: big})
	}
	compactStaleToolResults(msgs, 8)
	// 最早的 2 条大输出应被精简，最近 8 条保持完整。
	if len([]rune(msgs[1].Content.(string))) >= 3000 {
		t.Fatalf("早期工具输出未被精简: len=%d", len([]rune(msgs[1].Content.(string))))
	}
	if len([]rune(msgs[2].Content.(string))) >= 3000 {
		t.Fatalf("第 2 条早期工具输出未被精简")
	}
	if msgs[3].Content.(string) != big {
		t.Fatalf("最近 8 条工具输出不应被裁剪")
	}
}

func TestLocalFileReadWriteWithoutProject(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "sub", "note.txt")
	resolved, err := resolveLocalPath(nil, target)
	if err != nil || resolved != target {
		t.Fatalf("绝对路径解析异常: %s %v", resolved, err)
	}
	change, err := writeLocalFile(target, target, "第一行\n")
	if err != nil || change.Kind != "created" {
		t.Fatalf("无项目直接写文件失败: %+v %v", change, err)
	}
	text, truncated, err := readLocalFile(target)
	if err != nil || truncated || text != "第一行\n" {
		t.Fatalf("无项目直接读文件失败: %q %v %v", text, truncated, err)
	}
	entries, err := listLocalDir(filepath.Join(dir, "sub"))
	if err != nil || len(entries) != 1 || entries[0].Name != "note.txt" {
		t.Fatalf("无项目列目录失败: %+v %v", entries, err)
	}
}

func TestNeedsApprovalRules(t *testing.T) {
	proj := &task.Project{ID: "p1", Name: "demo", Path: t.TempDir()}
	noopApprove := func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil }
	base := task.RunInput{RequireApproval: true, Project: proj, Approve: noopApprove}

	// 项目内读取应直接放行
	if _, need := needsApproval(base, model.Function{Name: "read_file", Arguments: `{"path":"README.md"}`}); need {
		t.Fatal("项目内 read_file 不应弹窗审批")
	}
	// 联网搜索应直接放行
	if _, need := needsApproval(base, model.Function{Name: "web_search", Arguments: `{"query":"go"}`}); need {
		t.Fatal("web_search 不应弹窗审批")
	}
	// 项目外读取必须申请审批
	if req, need := needsApproval(base, model.Function{Name: "read_file", Arguments: `{"path":"../secret.txt"}`}); !need || req.Category != "local_read" {
		t.Fatalf("项目外 read_file 必须审批: need=%v req=%+v", need, req)
	}
	// 项目内写入也必须申请审批
	if req, need := needsApproval(base, model.Function{Name: "write_file", Arguments: `{"path":"a.txt","text":"hi"}`}); !need || req.Category != "write_file" {
		t.Fatalf("write_file 必须审批: need=%v req=%+v", need, req)
	}
	// 执行命令必须申请审批
	if req, need := needsApproval(base, model.Function{Name: "run_command", Arguments: `{"command":"git","args":["status"]}`}); !need || req.Category != "run_command" {
		t.Fatalf("run_command 必须审批: need=%v req=%+v", need, req)
	}
	// 完全访问模式下全部直接放行
	full := base
	full.RequireApproval = false
	if _, need := needsApproval(full, model.Function{Name: "run_command", Arguments: `{"command":"rm","args":["-rf","tmp"]}`}); need {
		t.Fatal("完全访问模式不应触发审批")
	}
}

func TestSmartToolsAndDynamicPrompt(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := os.MkdirAll(filepath.Join(dir, "src"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "node_modules", "pkg"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "AGENTS.md"), []byte("始终使用中文注释并跑单测。"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "src", "app.go"), []byte("package app\n\nfunc Hello() string {\n\treturn \"old\"\n}\n"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "node_modules", "pkg", "ignored.go"), []byte("func Hello()"), 0644); err != nil {
		t.Fatal(err)
	}

	// 1. readLocalFileNumbered 带行号与区间读取
	readRes, err := readLocalFileNumbered(filepath.Join(dir, "src", "app.go"), 3, 5)
	if err != nil || !strings.Contains(readRes["text"].(string), "3: func Hello()") || readRes["totalLines"].(int) != 6 {
		t.Fatalf("带行号分段读取异常: %+v %v", readRes, err)
	}

	// 2. grep_search 命中 src/app.go 且跳过 node_modules
	grepRes, err := runGrepSearch(ctx, dir, "func Hello", "*.go", false)
	if err != nil || grepRes["count"].(int) != 1 {
		t.Fatalf("grep_search 结果异常: %+v %v", grepRes, err)
	}

	// 3. find_files 命中 src/app.go 且跳过 node_modules
	findRes, err := runFindFiles(ctx, dir, "*.go")
	if err != nil || findRes["count"].(int) != 1 || findRes["files"].([]string)[0] != "src/app.go" {
		t.Fatalf("find_files 结果异常: %+v %v", findRes, err)
	}

	// 4. edit_file 精准局部替换并支持撤销日志
	canonical, key, err := workspace.Resolve(dir)
	if err != nil {
		t.Fatal(err)
	}
	runner := &Runner{files: workspace.New(db)}
	input := task.RunInput{ID: "task-edit", Project: &task.Project{ID: "p1", Name: "demo", Path: canonical, DirectoryKey: key}}
	var sawFile *task.FileResult
	editRes, err := runner.applyEditFile(ctx, input, "src/app.go", filepath.Join(canonical, "src", "app.go"),
		`return "old"`, `return "new"`, false, func(u task.Update) {
			if u.File != nil {
				sawFile = u.File
			}
		})
	if err != nil || editRes["replacements"].(int) != 1 || sawFile == nil {
		t.Fatalf("edit_file 执行失败: %+v %v %v", editRes, sawFile, err)
	}
	updated, _ := os.ReadFile(filepath.Join(canonical, "src", "app.go"))
	if !strings.Contains(string(updated), `return "new"`) {
		t.Fatalf("edit_file 未写入新内容: %s", string(updated))
	}
	if err := runner.files.Undo("task-edit", canonical, key); err != nil {
		t.Fatalf("edit_file 改动应支持撤销: %v", err)
	}

	// 5. read_image 生成视觉 DataURL
	png1x1, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=")
	imgPath := filepath.Join(dir, "preview.png")
	if err := os.WriteFile(imgPath, png1x1, 0644); err != nil {
		t.Fatal(err)
	}
	_, injected, err := readLocalImage(imgPath, "preview.png")
	if err != nil || injected == nil || !strings.HasPrefix(injected.DataURL, "data:image/png;base64,") {
		t.Fatalf("read_image 失败: %+v %v", injected, err)
	}

	// 6. buildSystemPrompt 自动注入 AGENTS.md 与顶层目录
	prompt := buildSystemPrompt(ctx, input, true)
	if !strings.Contains(prompt, "始终使用中文注释并跑单测") || !strings.Contains(prompt, "src/") || !strings.Contains(prompt, "read_image") {
		t.Fatalf("系统提示词缺少项目规则或环境画像: %s", prompt)
	}
}

func TestOpenLocalWorkspaceAllowsConfiguredRoot(t *testing.T) {
	profile := t.TempDir()
	chosen := t.TempDir()
	canonical, err := filepath.EvalSymlinks(chosen)
	if err != nil {
		t.Fatal(err)
	}
	runner := &Runner{profile: profile}
	path := filepath.Join(canonical, "2026-12-16", "chat_custom")
	project, err := runner.openLocalWorkspace(path)
	if err != nil || project.Path != path || project.DirectoryKey == "" {
		t.Fatalf("应允许在配置的保存根目录下创建聊天工作区: %+v %v", project, err)
	}
	if info, err := os.Stat(path); err != nil || !info.IsDir() {
		t.Fatalf("聊天工作区目录未创建: %v", err)
	}
	legacyPath := filepath.Join(profile, "workspaces", "2026-12-16", "chat_builtin")
	legacy, err := runner.openLocalWorkspace(legacyPath)
	if err != nil || legacy.DirectoryKey == "" {
		t.Fatalf("内置工作区路径应保持可用: %+v %v", legacy, err)
	}
}

func TestDisableToolsSkipsToolDefinitionsAndEngineeringPrompt(t *testing.T) {
	runner := &Runner{}
	input := task.RunInput{DisableTools: true}
	if tools := runner.toolsFor(input, true, true, computerAccess{readOnly: true, action: true, browser: true}); len(tools) != 0 {
		t.Fatalf("纯聊天群聊禁用工具后不应再返回工具定义，实际 %d 个", len(tools))
	}
	normal := task.RunInput{}
	if tools := runner.toolsFor(normal, true, true, computerAccess{readOnly: true, action: true, browser: true}); len(tools) == 0 {
		t.Fatal("普通项目/会话仍应返回工具定义")
	}
	prompt := buildSystemPrompt(context.Background(), input, true)
	if strings.Contains(prompt, "## 工程任务") || strings.Contains(prompt, "grep_search") || strings.Contains(prompt, "edit_file") {
		t.Fatalf("纯聊天群聊系统提示不应包含工程工具指引，实际: %s", prompt)
	}
	if !strings.Contains(prompt, "群聊纯讨论场景") || !strings.Contains(prompt, "不需要也无法读写文件") {
		t.Fatalf("纯聊天群聊系统提示应说明纯文字讨论，实际: %s", prompt)
	}
	normalPrompt := buildSystemPrompt(context.Background(), normal, true)
	if !strings.Contains(normalPrompt, "## 工程任务") || !strings.Contains(normalPrompt, "grep_search") {
		t.Fatalf("普通会话系统提示仍应包含工程任务指引，实际: %s", normalPrompt)
	}
}

func TestComputerToolsExposedByGranularAccess(t *testing.T) {
	runner := &Runner{}
	names := func(access computerAccess, planOnly bool) map[string]bool {
		tools := runner.toolsFor(task.RunInput{PlanOnly: planOnly}, false, true, access)
		out := map[string]bool{}
		for _, tool := range tools {
			out[tool.Function.Name] = true
		}
		return out
	}
	readOnly := names(computerAccess{readOnly: true}, false)
	if !readOnly["desktop_inspect"] || !readOnly["desktop_screenshot"] {
		t.Fatalf("默认只读应暴露桌面巡检与截屏: %v", readOnly)
	}
	if readOnly["desktop_action"] || readOnly["browser_control"] || readOnly["computer_use"] {
		t.Fatalf("默认不应暴露键鼠写操作、浏览器操控或电脑操控子任务: %v", readOnly)
	}
	none := names(computerAccess{}, false)
	if none["desktop_inspect"] || none["desktop_screenshot"] || none["desktop_action"] || none["browser_control"] {
		t.Fatalf("关闭总开关后不应暴露任何电脑操控工具: %v", none)
	}
	full := names(computerAccess{readOnly: true, action: true, browser: true}, false)
	if !full["desktop_action"] || !full["browser_control"] || !full["computer_use"] {
		t.Fatalf("显式开启后应暴露写操作、浏览器操控与电脑操控子任务: %v", full)
	}
	planned := names(computerAccess{readOnly: true, action: true, browser: true}, true)
	if planned["desktop_action"] || planned["browser_control"] || planned["computer_use"] {
		t.Fatalf("计划模式下不应暴露写操作或子任务工具: %v", planned)
	}
}

func TestConciseReplyRulesInPrompts(t *testing.T) {
	ctx := context.Background()
	job := buildSystemPrompt(ctx, task.RunInput{BotName: "工程Bot", Turns: []task.Turn{{Role: "user", Text: "改一下按钮样式"}}}, true)
	for _, want := range []string{"## 回复要精炼", "先给结论或结果", "不写开场白", "工具调用之间不加过程旁白", "不重复贴代码全文"} {
		if !strings.Contains(job, want) {
			t.Fatalf("工程会话系统提示缺少精炼回复要求 %q", want)
		}
	}
	chat := buildSystemPrompt(ctx, task.RunInput{DisableTools: true, BotName: "讨论Bot"}, true)
	for _, want := range []string{"群聊发言像聊天", "默认 2–4 句", "不写标题层级", "群聊纯讨论场景"} {
		if !strings.Contains(chat, want) {
			t.Fatalf("群聊系统提示缺少精炼发言要求 %q", want)
		}
	}
	if strings.Contains(chat, "## 工程任务") {
		t.Fatal("纯聊天群聊不应注入工程任务指引")
	}
}

func TestCompactionThresholdCapsTokenBudget(t *testing.T) {
	cases := map[int]int{0: defaultCompactionTokens, 20000: 12000, 128000: maxCompactionTokens, 1000000: maxCompactionTokens}
	for window, want := range cases {
		if got := compactionThreshold(window); got != want {
			t.Fatalf("contextWindow=%d 压缩阈值应为 %d，实际 %d", window, want, got)
		}
	}
}

func TestTrimOversizedToolMessagesHonorsBudget(t *testing.T) {
	long := strings.Repeat("工具输出内容", 500) // 3000 runes
	msgs := []model.Message{
		{Role: "user", Content: "查日志"},
		{Role: "assistant", Content: "调用"},
		{Role: "tool", Content: long},
		{Role: "assistant", Content: "再来"},
		{Role: "tool", Content: strings.Repeat("最近输出", 200)},
	}
	trimOversizedToolMessages(msgs, 1, staleToolMaxRunes)
	old := msgs[2].Content.(string)
	if !strings.Contains(old, "已精简") {
		t.Fatal("较早的超长工具输出应被精简")
	}
	if got := utf8.RuneCountInString(old); got > staleToolMaxRunes+60 {
		t.Fatalf("精简后应接近 %d 字预算，实际 %d", staleToolMaxRunes, got)
	}
	if got := msgs[4].Content.(string); got != strings.Repeat("最近输出", 200) {
		t.Fatal("最近一条工具输出应保留原文")
	}
	// 刚好略高于阈值的长输出不应越裁越长。
	edge := strings.Repeat("字", staleToolMaxRunes+80)
	msgs[2].Content = edge
	trimOversizedToolMessages(msgs, 1, staleToolMaxRunes)
	if got := utf8.RuneCountInString(msgs[2].Content.(string)); got >= utf8.RuneCountInString(edge) {
		t.Fatalf("精简结果不应比原文更长: %d >= %d", got, len([]rune(edge)))
	}
}

func TestPlanModeAndWorkspaceTrimToolsAndMemoryInjection(t *testing.T) {
	runner := &Runner{}
	input := task.RunInput{
		PlanOnly: true, WorkspacePath: "/tmp/workspace-chat",
		Turns: []task.Turn{{Role: "user", Text: "1"}},
		OnStartWork: func(context.Context, task.StartWorkRequest) (task.StartWorkResult, error) {
			return task.StartWorkResult{}, nil
		},
		OnHandoffToBot: func(context.Context, task.HandoffRequest) (task.HandoffResult, error) {
			return task.HandoffResult{}, nil
		},
	}
	names := map[string]bool{}
	for _, tool := range runner.toolsFor(input, true, true, computerAccess{readOnly: true}) {
		names[tool.Function.Name] = true
	}
	for _, unwanted := range []string{"start_work", "handoff_to_bot", "code_intelligence", "git_status", "git_diff", "explore_codebase", "preview_screenshot"} {
		if names[unwanted] {
			t.Fatalf("计划模式/工作区聊天不应暴露工具 %q: %v", unwanted, names)
		}
	}
	for _, wanted := range []string{"read_file", "grep_search", "list_dir", "recall_memory", "read_image"} {
		if !names[wanted] {
			t.Fatalf("基础只读工具 %q 不应被移除: %v", wanted, names)
		}
	}
	if _, _, _, err := runner.invoke(context.Background(), input, model.Function{
		Name: "start_work", Arguments: `{"projectPath":"/tmp","title":"t","prompt":"p"}`,
	}, &invokeRuntime{}, func(task.Update) {}); err == nil {
		t.Fatal("计划模式调用 start_work 必须在服务端被拒绝")
	}

	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	memRunner := &Runner{db: db}
	if _, err := memRunner.saveLongMemory("", "preference", "用户偏好简洁中文回答"); err != nil {
		t.Fatal(err)
	}
	if _, err := memRunner.saveLongMemory("", "fact", "路由代理监听 8799 端口"); err != nil {
		t.Fatal(err)
	}
	if got := memRunner.memoryPromptTextFor("", "1"); got != "" {
		t.Fatalf("无有效关键词时不应注入记忆，实际: %s", got)
	}
	if got := memRunner.memoryPromptTextFor("", "请检查路由代理端口"); !strings.Contains(got, "8799") || strings.Contains(got, "简洁中文") {
		t.Fatalf("应按请求相关性过滤记忆，实际: %s", got)
	}
	if got := memRunner.memoryPromptTextFor("", "请用简洁中文说明"); !strings.Contains(got, "简洁中文") {
		t.Fatalf("相关偏好记忆应被注入，实际: %s", got)
	}
}

func TestRoutineRestrictionsFilterTools(t *testing.T) {
	runner := &Runner{}
	startWork := func(context.Context, task.StartWorkRequest) (task.StartWorkResult, error) {
		return task.StartWorkResult{}, nil
	}
	handoff := func(context.Context, task.HandoffRequest) (task.HandoffResult, error) {
		return task.HandoffResult{}, nil
	}
	names := func(input task.RunInput) map[string]bool {
		out := map[string]bool{}
		for _, tool := range runner.toolsFor(input, true, true, computerAccess{}) {
			out[tool.Function.Name] = true
		}
		return out
	}
	restricted := names(task.RunInput{
		DisableSubSessions: true,
		NetworkDisabled:    true,
		OnStartWork:        startWork,
		OnHandoffToBot:     handoff,
	})
	if restricted["start_work"] || restricted["handoff_to_bot"] || restricted["web_search"] {
		t.Fatalf("关闭子会话与网络后不应暴露对应工具: %v", restricted)
	}
	open := names(task.RunInput{OnStartWork: startWork, OnHandoffToBot: handoff})
	if !open["start_work"] || !open["handoff_to_bot"] || !open["web_search"] {
		t.Fatalf("默认应暴露子会话与网络工具: %v", open)
	}
}
