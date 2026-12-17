package live

import (
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

func exposed(name string, tools []model.Tool) bool {
	for _, tool := range tools {
		if tool.Function.Name == name {
			return true
		}
	}
	return false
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
		)
	}
	return tools
}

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
