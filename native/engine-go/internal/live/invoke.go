// invoke.go 负责将模型发出的单次工具调用按名称分发到内置文件/搜索/命令/子代理工具或外部 MCP 服务。
package live

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"xingzhou-agent/native/engine-go/internal/computer"
	"xingzhou-agent/native/engine-go/internal/mcp"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/search"
	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// invokeRuntime 聚合单次任务执行期间各工具共享的模型路由、MCP 绑定、搜索客户端及文件编辑基线。
type invokeRuntime struct {
	helper             *route
	external           map[string]mcp.Binding
	client             *model.Client
	selected           settings.Model
	options            model.StreamOptions
	searcher           *search.Client
	baselines          map[string]localFileBaseline
	baseMu             *sync.Mutex
	blockedApps        []string
	snapshots          *computer.SnapshotStore
	browserEvalEnabled bool
	access             computerAccess
}

// invoke 按工具名解析参数并路由到具体执行器，返回可序列化给模型的结果、可选图片注入及文件变更记录。
func (r *Runner) invoke(
	ctx context.Context,
	input task.RunInput,
	call model.Function,
	rt *invokeRuntime,
	emit func(task.Update),
) (any, *injectedImage, *task.FileResult, error) {
	if rt == nil {
		rt = &invokeRuntime{}
	}
	if binding, ok := rt.external[call.Name]; ok {
		v, err := binding.Call(ctx, call.Arguments)
		return v, nil, nil, err
	}
	if call.Name == "ask_user" {
		answer, err := ask(ctx, input, call.Arguments)
		return answer, nil, nil, err
	}
	if input.PlanOnly && (call.Name == "start_work" || call.Name == "handoff_to_bot") {
		return nil, nil, nil, errors.New("只读模式不能派发工作会话或交接任务")
	}
	if input.DisableSubSessions && (call.Name == "start_work" || call.Name == "handoff_to_bot" || call.Name == "delegate_bot") {
		return nil, nil, nil, errors.New("当前定时任务未允许派生子会话")
	}
	if input.NetworkDisabled && call.Name == "web_search" {
		return nil, nil, nil, errors.New("当前定时任务未开启使用网络")
	}
	if call.Name == "run_command" {
		res, err := r.runCommand(ctx, input, call.Arguments, emit)
		return res, nil, nil, err
	}
	if call.Name == "delegate_bot" {
		res, err := runDelegateBot(ctx, input, call.Arguments, emit)
		return res, nil, nil, err
	}
	if call.Name == "start_work" {
		if input.OnStartWork == nil {
			return nil, nil, nil, errors.New("当前对话不支持派发工作会话")
		}
		var req task.StartWorkRequest
		if err := json.Unmarshal([]byte(call.Arguments), &req); err != nil {
			return nil, nil, nil, errors.New("start_work 参数无效")
		}
		res, err := input.OnStartWork(ctx, req)
		return res, nil, nil, err
	}
	if call.Name == "handoff_to_bot" {
		if input.OnHandoffToBot == nil {
			return nil, nil, nil, errors.New("当前对话不支持 Bot 间交接")
		}
		var req task.HandoffRequest
		if err := json.Unmarshal([]byte(call.Arguments), &req); err != nil {
			return nil, nil, nil, errors.New("handoff_to_bot 参数无效")
		}
		res, err := input.OnHandoffToBot(ctx, req)
		return res, nil, nil, err
	}
	if call.Name == "ssh_list_servers" || call.Name == "ssh_read_file" || call.Name == "ssh_exec" || call.Name == "ssh_list_ports" {
		if input.SSHTool == nil {
			return nil, nil, nil, errors.New("当前 Bot 未获授权使用 SSH 工具")
		}
		var args map[string]any
		if strings.TrimSpace(call.Arguments) != "" {
			_ = json.Unmarshal([]byte(call.Arguments), &args)
		}
		res, err := input.SSHTool(ctx, call.Name, args)
		return res, nil, nil, err
	}
	if call.Name == "report_step" {
		if input.OnReportStep == nil {
			return nil, nil, nil, errors.New("当前步骤不支持 report_step 回报")
		}
		var req task.ReportStepRequest
		if err := json.Unmarshal([]byte(call.Arguments), &req); err != nil {
			return nil, nil, nil, errors.New("report_step 参数无效")
		}
		res, err := input.OnReportStep(ctx, req)
		return res, nil, nil, err
	}
	if call.Name == "desktop_inspect" {
		res, img, err := r.runDesktopInspect(ctx, call.Arguments, rt)
		return res, img, nil, err
	}
	if call.Name == "desktop_screenshot" {
		res, img, err := r.runDesktopScreenshot(ctx, call.Arguments, rt)
		return res, img, nil, err
	}
	if call.Name == "desktop_action" {
		res, err := r.runDesktopAction(ctx, call.Arguments, rt, emit)
		return res, nil, nil, err
	}
	if call.Name == "browser_control" {
		res, img, err := r.runBrowserControl(ctx, call.Arguments, rt, emit)
		return res, img, nil, err
	}
	if call.Name == "computer_use" {
		res, err := r.runComputerSubagent(ctx, input, call.Arguments, rt, emit)
		return res, nil, nil, err
	}
	var args struct {
		Path          string           `json:"path"`
		Text          *string          `json:"text"`
		OldText       string           `json:"oldText"`
		NewText       string           `json:"newText"`
		ReplaceAll    bool             `json:"replaceAll"`
		Edits         []fileEditHunk   `json:"edits"`
		Operations    []patchOperation `json:"operations"`
		Action        string
		Line, Column  int
		StartLine     int    `json:"startLine"`
		EndLine       int    `json:"endLine"`
		Pattern       string `json:"pattern"`
		Glob          string `json:"glob"`
		CaseSensitive bool   `json:"caseSensitive"`
		ContextLines  int    `json:"contextLines"`
		Query         string `json:"query"`
		Question      string `json:"question"`
		Staged        bool   `json:"staged"`
		Kind          string `json:"kind"`
		Scope         string `json:"scope"`
		ID            string `json:"id"`
		Width         int    `json:"width"`
		Height        int    `json:"height"`
		WaitMs        int    `json:"waitMs"`
	}
	if err := json.Unmarshal([]byte(call.Arguments), &args); err != nil {
		return nil, nil, nil, errors.New("工具参数无效")
	}
	if call.Name == "remember" {
		if args.Text == nil {
			return nil, nil, nil, errors.New("记忆参数缺少 text")
		}
		mem, err := r.saveLongMemory(memoryScope(input, args.Scope), args.Kind, *args.Text)
		return mem, nil, nil, err
	}
	if call.Name == "recall_memory" {
		scope := ""
		if input.Project != nil {
			scope = input.Project.Path
		}
		memories, err := r.searchLongMemories(scope, args.Query)
		return memories, nil, nil, err
	}
	if call.Name == "forget_memory" {
		err := r.forgetLongMemory(args.ID)
		return map[string]any{"forgotten": args.ID}, nil, nil, err
	}
	if call.Name == "web_search" {
		results, err := rt.searcher.Search(ctx, args.Query)
		if err != nil {
			return nil, nil, nil, err
		}
		for _, result := range results {
			emit(task.Update{Source: &task.Source{Title: result.Title, URL: result.URL}})
		}
		return results, nil, nil, nil
	}
	if call.Name == "preview_screenshot" {
		if !rt.selected.SupportsImage {
			return nil, nil, nil, errors.New("当前模型不支持视觉图片输入")
		}
		meta, img, err := runPreviewScreenshot(ctx, input.Project, args.Path, args.Width, args.Height, args.WaitMs)
		return meta, img, nil, err
	}
	if call.Name == "explore_codebase" {
		explorer := route{rt.client, rt.selected, rt.options}
		if rt.helper != nil {
			explorer = *rt.helper
		}
		res, err := runExploreSubagent(ctx, explorer.client, explorer.selected, explorer.options, input.Project, args.Question, args.Path, emit)
		return res, nil, nil, err
	}
	if call.Name == "apply_patch" {
		res, err := r.runApplyPatch(ctx, input, args.Operations, rt.baselines, rt.baseMu, emit)
		return res, nil, nil, err
	}
	if call.Name == "git_diff" {
		baseDir := ""
		if input.Project != nil {
			baseDir = input.Project.Path
		}
		if baseDir == "" {
			return nil, nil, nil, errors.New("当前任务缺少工作目录")
		}
		res, err := runGitDiff(ctx, baseDir, args.Path, args.Staged)
		return res, nil, nil, err
	}

	target, err := resolveLocalPath(input.Project, args.Path)
	if err != nil {
		return nil, nil, nil, err
	}
	switch call.Name {
	case "code_intelligence":
		out, err := languageQuery(ctx, target, args.Action, args.Line, args.Column)
		return out, nil, nil, err
	case "list_dir":
		entries, err := listProjectDir(input.Project, target)
		return entries, nil, nil, err
	case "read_file":
		res, err := readProjectFile(input.Project, target, args.Path, args.StartLine, args.EndLine)
		return res, nil, nil, err
	case "grep_search":
		res, err := runGrepSearchInProject(ctx, input.Project, target, args.Pattern, args.Glob, args.CaseSensitive, args.ContextLines)
		return res, nil, nil, err
	case "find_files":
		res, err := runFindFiles(ctx, target, args.Pattern)
		return res, nil, nil, err
	case "git_status":
		res, err := runGitStatus(ctx, target)
		return res, nil, nil, err
	case "read_image":
		if !rt.selected.SupportsImage {
			return nil, nil, nil, errors.New("当前模型不支持视觉图片输入")
		}
		meta, img, err := readProjectImage(input.Project, target, args.Path)
		return meta, img, nil, err
	case "edit_file":
		res, stepFile, err := r.applyEditFileBatch(
			ctx, input, args.Path, target, args.OldText, args.NewText, args.ReplaceAll, args.Edits, rt.baselines, rt.baseMu, emit,
		)
		if err == nil {
			addProjectContext(input.Project, target, res)
			if stepFile != nil {
				diagnoseEdit(ctx, target, res)
			}
		}
		return res, nil, stepFile, err
	case "write_file":
		if args.Text == nil {
			return nil, nil, nil, errors.New("写入参数缺少 text")
		}
		change, stepFile, err := r.writeWithJournalFallback(ctx, input, args.Path, target, *args.Text, rt.baselines, rt.baseMu, emit)
		if err != nil {
			return nil, nil, nil, err
		}
		result := map[string]any{"path": change.Path, "change": change.Kind}
		addProjectContext(input.Project, target, result)
		if stepFile != nil {
			diagnoseEdit(ctx, target, result)
		}
		return result, nil, stepFile, nil
	default:
		return nil, nil, nil, errors.New("未知工具")
	}
}

// reportFileChange 计算文件差异并向前端推送文件变更事件，返回给模型用的简明结果。
func reportFileChange(change workspace.Change, absolutePath string, emit func(task.Update)) map[string]string {
	if change.Kind != "unchanged" {
		summary := workspace.DescribeDiff(change)
		emit(task.Update{File: &task.FileResult{
			Path: change.Path, AbsolutePath: absolutePath, Change: change.Kind, Diff: summary.Text,
			Added: &summary.Added, Removed: &summary.Removed,
		}})
	}
	return map[string]string{"path": change.Path, "change": change.Kind}
}
