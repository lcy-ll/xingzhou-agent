// SSH 与 Bot 间交接（handoff_to_bot）的工具 Schema 定义。
package live

import "xingzhou-agent/native/engine-go/internal/model"

func handoffToBotTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "handoff_to_bot",
			Description: "将子任务交接给另一个已启用的 Bot 执行，并在完成后把对方结果摘要带回当前对话。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"target":      map[string]any{"type": "string", "description": "目标 Bot 的 @handle 或 ID"},
					"prompt":      map[string]any{"type": "string", "description": "交接给目标 Bot 的具体任务说明"},
					"projectPath": map[string]any{"type": "string", "description": "可选的项目绝对路径（需当前 Bot 对该路径具备写或命令权限）"},
				},
				"required": []string{"target", "prompt"},
			},
		},
	}
}

func sshTools() []model.Tool {
	return []model.Tool{
		{
			Type: "function",
			Function: model.ToolDefinition{
				Name:        "ssh_list_servers",
				Description: "列出当前 Bot 已获授权访问的 SSH 服务器列表（含 ID、主机、端口、生产标记与授权级别）。",
				Parameters: map[string]any{
					"type":       "object",
					"properties": map[string]any{},
				},
			},
		},
		{
			Type: "function",
			Function: model.ToolDefinition{
				Name:        "ssh_read_file",
				Description: "只读查看远程 SSH 服务器上的指定文件内容（受行数与字节数限制）。",
				Parameters: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"server_id": map[string]any{"type": "string", "description": "目标 SSH 服务器 ID"},
						"path":      map[string]any{"type": "string", "description": "远程文件绝对路径"},
						"max_lines": map[string]any{"type": "integer", "description": "最多读取行数（默认 200，上限 1000）"},
						"max_bytes": map[string]any{"type": "integer", "description": "最多读取字节数（默认 32768，上限 65536）"},
					},
					"required": []string{"server_id", "path"},
				},
			},
		},
		{
			Type: "function",
			Function: model.ToolDefinition{
				Name:        "ssh_list_ports",
				Description: "查看远程 SSH 服务器当前监听的 TCP 端口（只读操作）。",
				Parameters: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"server_id": map[string]any{"type": "string", "description": "目标 SSH 服务器 ID"},
					},
					"required": []string{"server_id"},
				},
			},
		},
		{
			Type: "function",
			Function: model.ToolDefinition{
				Name:        "ssh_exec",
				Description: "在已获 exec 授权的远程 SSH 服务器上执行单条命令（默认超时 60 秒，最长 300 秒，输出截断至 64KB；生产环境或高危命令需人工审批）。",
				Parameters: map[string]any{
					"type": "object",
					"properties": map[string]any{
						"server_id":   map[string]any{"type": "string", "description": "目标 SSH 服务器 ID"},
						"command":     map[string]any{"type": "string", "description": "要执行的远程 Shell 命令"},
						"timeout_sec": map[string]any{"type": "integer", "description": "超时秒数（默认 60，最大 300）"},
					},
					"required": []string{"server_id", "command"},
				},
			},
		},
	}
}
