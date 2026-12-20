// tool_registry.go 按任务模式、模型多模态能力与搜索配置动态装配暴露给模型的工具列表。
package live

import (
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// exposed 检查指定工具名是否在当前轮次暴露给模型的工具白名单中。
func exposed(name string, tools []model.Tool) bool {
	for _, tool := range tools {
		if tool.Function.Name == name {
			return true
		}
	}
	return false
}

// computerAccess 描述本轮允许暴露的电脑操控能力分级：只读巡检默认开放，写动作与浏览器操控需显式开启。
type computerAccess struct {
	known    bool
	readOnly bool
	action   bool
	browser  bool
}

// computerAccessFrom 将 Agent 持久化设置转换为工具装配所需的分级开关。
func computerAccessFrom(cfg interface {
	ComputerEnabled() bool
	AllowDesktopAction() bool
	AllowBrowser() bool
}) computerAccess {
	return computerAccess{
		known:    true,
		readOnly: cfg.ComputerEnabled(),
		action:   cfg.AllowDesktopAction(),
		browser:  cfg.AllowBrowser(),
	}
}

// tools 根据搜索开关、视觉能力、只读计划模式与协作 Bot 配置组装本轮可用工具声明。
// toolsFor 按运行场景返回工具定义：纯聊天群聊（DisableTools）默认不加载常规工具，若启用 start_work 则仅暴露 start_work。
func (r *Runner) toolsFor(input task.RunInput, canSearch, supportsImage bool, access computerAccess) []model.Tool {
	if input.DisableTools {
		var only []model.Tool
		if input.OnStartWork != nil {
			only = append(only, startWorkTool())
		}
		if input.OnReportStep != nil {
			only = append(only, reportStepTool())
		}
		return only
	}
	tools := r.tools(input, canSearch, supportsImage)
	if input.OnStartWork != nil {
		tools = append(tools, startWorkTool())
	}
	if input.OnHandoffToBot != nil {
		tools = append(tools, handoffToBotTool())
	}
	if input.SSHTool != nil {
		sshToolsList := sshTools()
		if input.PlanOnly {
			// 只读模式仅暴露查询类 SSH 工具，执行类工具由服务端 PlanOnly 再次拦截。
			filtered := make([]model.Tool, 0, len(sshToolsList))
			for _, t := range sshToolsList {
				if t.Function.Name != "ssh_exec" {
					filtered = append(filtered, t)
				}
			}
			sshToolsList = filtered
		}
		tools = append(tools, sshToolsList...)
	}
	if input.OnReportStep != nil {
		tools = append(tools, reportStepTool())
	}
	if input.TeamRole == "" {
		if access.readOnly {
			tools = append(tools, desktopInspectTool())
			if supportsImage {
				tools = append(tools, desktopScreenshotTool())
			}
		}
		if !input.PlanOnly {
			if access.action {
				tools = append(tools, desktopActionTool())
			}
			if access.browser {
				tools = append(tools, browserControlTool())
			}
			if access.action || access.browser {
				tools = append(tools, computerUseTool())
			}
		}
	}
	return tools
}

func startWorkTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "start_work",
			Description: "在已授权的本机项目目录派发一个独立的工作会话执行工程任务，完成后将结果摘要回写到当前对话。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"projectPath": map[string]any{"type": "string", "description": "目标项目的绝对目录路径"},
					"title":       map[string]any{"type": "string", "description": "简短的工作会话标题"},
					"prompt":      map[string]any{"type": "string", "description": "需要在这个项目目录里执行的具体任务说明"},
					"worktree":    map[string]any{"type": "boolean", "description": "是否在独立 Git worktree 中隔离执行（可选）"},
					"visibility":  map[string]any{"type": "string", "enum": []string{"project", "private"}, "description": "工作会话在项目侧栏中的可见性，默认 project"},
				},
				"required":             []string{"projectPath", "title", "prompt"},
				"additionalProperties": false,
			},
		},
	}
}

func reportStepTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "report_step",
			Description: "提交当前工作流步骤的结果并推进流程。只能在完成本步骤后调用一次；outcome 必须是步骤说明中列出的可选结果之一。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"outcome":      map[string]any{"type": "string", "description": "本步骤的结果名称，必须是步骤说明中列出的 outcome"},
					"note":         map[string]any{"type": "string", "description": "本次完成情况、结论或需要后续步骤知道的信息"},
					"documentRef":  map[string]any{"type": "string", "description": "当步骤要求交付文档（handIn=document）时必填，填写文档标识或路径"},
					"deliverables": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "本次改动或产出的文件路径列表（可选）"},
				},
				"required":             []string{"outcome"},
				"additionalProperties": false,
			},
		},
	}
}

func (r *Runner) tools(input task.RunInput, canSearch, supportsImage bool) []model.Tool {
	var tools []model.Tool
	if canSearch {
		tools = append(tools, definition("web_search", "使用公开关键词联网查找网页，引用返回的来源。", "query"))
	}
	tools = append(tools,
		languageTool(),
		findFilesTool(),
		grepSearchTool(),
		definition("list_dir", "列出本机目录内容。支持当前工作目录的相对路径（根目录为 .）、~ 或绝对路径。", "path"),
		readFileTool(),
		gitStatusTool(),
		gitDiffTool(),
		exploreCodebaseTool(),
		recallMemoryTool(),
	)
	if input.Ask != nil {
		tools = append(tools, questionTool())
	}
	if input.DelegateBot != nil && len(input.ProjectBots) > 0 {
		tools = append(tools, delegateBotTool())
	}
	if supportsImage {
		tools = append(tools, readImageTool(), previewScreenshotTool())
	}
	if !input.PlanOnly {
		tools = append(tools,
			editFileTool(),
			applyPatchTool(),
			definition("write_file", "新建文件或整文件覆写本机文本文件（自动创建父目录）。修改已有代码优先使用 edit_file 或 apply_patch。", "path", "text"),
			commandTool(),
			rememberTool(),
			forgetMemoryTool(),
		)
	}
	return tools
}

// ListDir 通过安全工作区封装列出项目指定子目录内容，供前端文件树浏览使用。
func (r *Runner) ListDir(project task.Project, dir string) ([]workspace.DirEntry, error) {
	if dir == "" {
		dir = "."
	}
	entries, err := workspace.List(project.Path, project.DirectoryKey, dir)
	if err != nil {
		return nil, &task.Error{Code: "workspace_error", Message: "无法列出项目目录。"}
	}
	return entries, nil
}

// definition 快速构造全部必填字符串参数的简单工具 JSON Schema 声明。
func definition(name, description string, properties ...string) model.Tool {
	fields := make(map[string]any, len(properties))
	for _, key := range properties {
		fields[key] = map[string]string{"type": "string"}
	}
	return model.Tool{Type: "function", Function: model.ToolDefinition{
		Name: name, Description: description, Parameters: map[string]any{
			"type": "object", "properties": fields, "required": properties, "additionalProperties": false,
		},
	}}
}
