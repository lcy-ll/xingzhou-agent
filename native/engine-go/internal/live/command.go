package live

import (
	"context"
	"encoding/json"
	"errors"
	"os"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

func commandTool() model.Tool {
	tool := definition("run_command",
		"以当前本机用户完整权限运行任意本地命令或 Shell 命令。可传可执行文件名与 args 参数数组，也可直接将完整 shell 命令传入 command（不传 args 时自动通过 zsh -c 执行）。无命令白名单、无路径或固定超时限制。", "command")
	fields := tool.Function.Parameters["properties"].(map[string]any)
	fields["args"] = map[string]any{"type": "array", "items": map[string]string{"type": "string"}}
	fields["cwd"] = map[string]string{"type": "string", "description": "工作目录，支持相对路径、~ 或任意绝对路径，默认为当前项目根目录或用户主目录"}
	fields["timeoutMs"] = map[string]any{"type": "integer", "description": "可选超时毫秒数，不传或 0 表示不限时（随时可由用户手动停止）"}
	fields["purpose"] = map[string]string{"type": "string"}
	return tool
}

func runCommand(ctx context.Context, input task.RunInput, arguments string, emit func(task.Update)) (any, error) {
	var call workspace.CommandInput
	if json.Unmarshal([]byte(arguments), &call) != nil {
		return nil, errors.New("命令参数无效")
	}
	baseDir := ""
	if input.Project != nil {
		baseDir = input.Project.Path
	} else {
		baseDir, _ = os.UserHomeDir()
	}
	result, err := workspace.RunLocalCommand(ctx, baseDir, call)
	if err != nil {
		return nil, err
	}
	emit(task.Update{Command: &result})
	return result, nil
}
