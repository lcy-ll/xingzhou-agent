// tool_summary.go 负责只读并发安全判定、工具调用入参摘要与面向步骤卡片的输出精简。
package live

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"strings"
	"xingzhou-agent/native/engine-go/internal/computer"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/search"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// isParallelSafeReadTool 报告工具是否无副作用且可在同一批工具调用中自动并发执行。
func isParallelSafeReadTool(name string) bool {
	switch name {
	case "code_intelligence", "list_dir", "read_file", "grep_search", "find_files", "read_image", "web_search", "git_status", "git_diff", "explore_codebase":
		return true
	default:
		return false
	}
}

// compactStaleToolResults 保留为兼容入口，默认按温和阈值精简超长早期工具输出。
func compactStaleToolResults(messages []model.Message, keepRecent int) {
	trimOversizedToolMessages(messages, keepRecent, staleToolMaxRunes)
}

// toolDetail 从工具 JSON 参数中提取单行简短定位信息（路径、模式、命令等）用于步骤卡片标题。
func toolDetail(call model.Function) string {
	// 只保留用户定位步骤所需的摘要，文件内容与命令参数仍由对应功能展示。
	var args struct {
		Path       string
		Query      string
		Pattern    string
		Command    string
		Purpose    string
		Question   string
		Bot        string
		Goal       string
		App        string
		Action     string
		URL        string
		ElementID  int
		Ref        int
		Operations []struct {
			Action string
			Path   string
		}
	}
	if err := json.Unmarshal([]byte(call.Arguments), &args); err != nil {
		return ""
	}
	var detail string
	switch call.Name {
	case "ask_user":
		detail = args.Question
	case "code_intelligence", "list_dir", "read_file", "write_file", "edit_file", "read_image", "preview_screenshot":
		detail = args.Path
	case "apply_patch":
		if len(args.Operations) > 0 {
			paths := make([]string, 0, min(len(args.Operations), 4))
			for _, op := range args.Operations[:min(len(args.Operations), 4)] {
				if op.Path != "" {
					paths = append(paths, filepath.Base(op.Path))
				}
			}
			detail = fmt.Sprintf("%d 个文件 · %s", len(args.Operations), strings.Join(paths, ", "))
		}
	case "explore_codebase":
		detail = args.Question
		if args.Path != "" && args.Path != "." {
			detail += " · " + args.Path
		}
	case "computer_use":
		detail = args.Goal
		if args.App != "" {
			detail = args.App + " · " + detail
		}
	case "delegate_bot":
		detail = args.Bot
		if args.Goal != "" {
			detail += " · " + args.Goal
		}
	case "git_status":
		detail = args.Path
		if detail == "" {
			detail = "."
		}
	case "git_diff":
		detail = args.Path
		if detail == "" {
			detail = "全部改动"
		}
	case "grep_search", "find_files":
		detail = args.Pattern
		if args.Path != "" && args.Path != "." {
			detail += " · " + args.Path
		}
	case "web_search":
		detail = args.Query
	case "run_command":
		detail = args.Command
		if args.Purpose != "" {
			detail += " · " + args.Purpose
		}
	case "desktop_inspect":
		detail = args.App
		if detail == "" {
			detail = "当前前台窗口"
		}
	case "desktop_screenshot":
		detail = args.App
		if detail == "" {
			detail = "当前画面"
		}
	case "desktop_action":
		detail = args.Action
		if args.App != "" {
			detail += " · " + args.App
		}
		if args.ElementID > 0 {
			detail += fmt.Sprintf(" #%d", args.ElementID)
		}
	case "browser_control":
		detail = args.Action
		if args.URL != "" {
			detail += " · " + args.URL
		} else if args.Ref > 0 {
			detail += fmt.Sprintf(" #%d", args.Ref)
		}
	}
	text := []rune(strings.Join(strings.Fields(detail), " "))
	if len(text) > 160 {
		return string(text[:160]) + "…"
	}
	return string(text)
}

// summarizeStepOutput 将各工具的执行结果裁剪格式化为前端步骤详情展示文本及文件增删行数。
func summarizeStepOutput(name string, value any, file *task.FileResult, cmd *workspace.CommandResult) (string, int, int) {
	clip := func(s string, maxChars int) string {
		r := []rune(strings.TrimSpace(s))
		if len(r) > maxChars {
			return string(r[:maxChars]) + "\n…（已截断）"
		}
		return string(r)
	}
	switch name {
	case "code_intelligence":
		return clip(fmt.Sprint(value), 2400), 0, 0
	case "write_file", "edit_file":
		if file == nil {
			return "", 0, 0
		}
		if file.Added == nil || file.Removed == nil {
			return clip(file.Diff, 2400), 0, 0
		}
		return clip(file.Diff, 2400), *file.Added, *file.Removed
	case "apply_patch":
		if m, ok := value.(map[string]any); ok {
			addN, _ := m["totalAdded"].(int)
			remN, _ := m["totalRemoved"].(int)
			var lines []string
			if list, ok := m["files"].([]map[string]any); ok {
				for _, item := range list {
					p, _ := item["path"].(string)
					act, _ := item["action"].(string)
					a, _ := item["added"].(int)
					r, _ := item["removed"].(int)
					if act == "deleted" {
						lines = append(lines, "删除 "+p)
					} else {
						lines = append(lines, fmt.Sprintf("%s %s (+%d -%d)", act, p, a, r))
					}
				}
			}
			return clip(strings.Join(lines, "\n"), 2200), addN, remN
		}
	case "explore_codebase":
		if m, ok := value.(map[string]any); ok {
			rounds, _ := m["rounds"].(int)
			summary, _ := m["summary"].(string)
			files, _ := m["filesRead"].([]string)
			header := fmt.Sprintf("探索 %d 轮 · 阅读 %d 个文件", rounds, len(files))
			if strings.TrimSpace(summary) != "" {
				return clip(header+"\n"+summary, 2400), 0, 0
			}
			return header, 0, 0
		}
	case "delegate_bot":
		if m, ok := value.(map[string]any); ok {
			botName, _ := m["botName"].(string)
			status, _ := m["status"].(string)
			summary, _ := m["summary"].(string)
			files, _ := m["files"].([]string)
			header := fmt.Sprintf("Bot「%s」· %s", botName, status)
			if len(files) > 0 {
				header += fmt.Sprintf(" · 改动 %d 个文件", len(files))
			}
			if strings.TrimSpace(summary) != "" {
				return clip(header+"\n"+summary, 2400), 0, 0
			}
			return header, 0, 0
		}
	case "grep_search":
		if m, ok := value.(map[string]any); ok {
			if list, ok := m["matches"].([]string); ok && len(list) > 0 {
				return clip(strings.Join(list, "\n"), 2200), 0, 0
			}
			return "未找到匹配项", 0, 0
		}
	case "find_files":
		if m, ok := value.(map[string]any); ok {
			if list, ok := m["files"].([]string); ok && len(list) > 0 {
				return clip(strings.Join(list, "\n"), 2000), 0, 0
			}
			return "未找到匹配文件", 0, 0
		}
	case "read_image", "preview_screenshot":
		if m, ok := value.(map[string]any); ok {
			if w, okW := m["width"]; okW {
				return fmt.Sprintf("%vx%v · %v · %v 字节", w, m["height"], m["mediaType"], m["sizeBytes"]), 0, 0
			}
			return fmt.Sprintf("%v · %v 字节", m["mediaType"], m["sizeBytes"]), 0, 0
		}
	case "git_status":
		if m, ok := value.(map[string]any); ok {
			if isRepo, _ := m["isGitRepo"].(bool); !isRepo {
				return "非 Git 仓库", 0, 0
			}
			var lines []string
			if br, _ := m["branch"].(string); br != "" {
				lines = append(lines, "分支："+br)
			}
			if dirty, ok := m["dirtyFiles"].([]string); ok && len(dirty) > 0 {
				lines = append(lines, strings.Join(dirty[:min(len(dirty), 20)], "\n"))
			} else {
				lines = append(lines, "工作区干净")
			}
			if stat, _ := m["diffStat"].(string); stat != "" {
				lines = append(lines, stat)
			}
			return clip(strings.Join(lines, "\n"), 2200), 0, 0
		}
	case "git_diff":
		if m, ok := value.(map[string]any); ok {
			if diff, _ := m["diff"].(string); strings.TrimSpace(diff) != "" {
				return clip(diff, 2400), 0, 0
			}
			return "无差异", 0, 0
		}
	case "run_command":
		if cmd == nil {
			return "", 0, 0
		}
		var parts []string
		parts = append(parts, fmt.Sprintf("$ %s（退出码 %d，%dms）", cmd.DisplayCommand(), cmd.ExitCode, cmd.DurationMS))
		if s := strings.TrimSpace(cmd.Stdout); s != "" {
			parts = append(parts, s)
		}
		if s := strings.TrimSpace(cmd.Stderr); s != "" {
			parts = append(parts, "[stderr]\n"+s)
		}
		return clip(strings.Join(parts, "\n"), 3200), 0, 0
	case "list_dir":
		if entries, ok := value.([]workspace.DirEntry); ok {
			names := make([]string, 0, min(len(entries), 30))
			for _, e := range entries[:min(len(entries), 30)] {
				if e.Kind == "directory" {
					names = append(names, e.Name+"/")
				} else {
					names = append(names, e.Name)
				}
			}
			suffix := ""
			if len(entries) > 30 {
				suffix = fmt.Sprintf("\n…共 %d 项", len(entries))
			}
			return strings.Join(names, "  ") + suffix, 0, 0
		}
	case "read_file":
		if m, ok := value.(map[string]any); ok {
			if txt, ok := m["text"].(string); ok {
				lines := strings.Count(txt, "\n") + 1
				return fmt.Sprintf("共 %d 行（%d 字节）\n%s", lines, len(txt), clip(txt, 1200)), 0, 0
			}
		}
	case "web_search":
		if results, ok := value.([]search.Result); ok && len(results) > 0 {
			lines := make([]string, 0, len(results))
			for _, res := range results {
				lines = append(lines, "• "+res.Title+"\n  "+res.URL)
			}
			return clip(strings.Join(lines, "\n"), 2000), 0, 0
		}
	case "desktop_inspect":
		if res, ok := value.(computer.InspectResult); ok {
			return clip(res.Summary, 2200), 0, 0
		}
	case "desktop_screenshot":
		if shot, ok := value.(computer.ScreenshotResult); ok {
			note := fmt.Sprintf("%dx%d（逻辑 %dx%d）", shot.ImageW, shot.ImageH, shot.LogicalW, shot.LogicalH)
			if shot.Annotated {
				note += fmt.Sprintf(" · 已标注 %d 个控件", shot.ElementCount)
			}
			return note, 0, 0
		}
	case "desktop_action":
		if res, ok := value.(computer.ActionResult); ok {
			return clip(res.Detail, 1200), 0, 0
		}
	case "browser_control":
		if res, ok := value.(computer.BrowserResult); ok {
			if res.Snapshot != "" {
				return clip(res.Snapshot, 2200), 0, 0
			}
			return clip(res.Detail, 1200), 0, 0
		}
	case "computer_use":
		if res, ok := value.(map[string]any); ok {
			if summary, ok := res["summary"].(string); ok {
				return clip(summary, 3000), 0, 0
			}
		}
	}
	return "", 0, 0
}
