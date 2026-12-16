package live

import (
	"context"
	"encoding/json"
	"errors"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

func commandTool() model.Tool {
	tool := definition("run_command",
		"从当前项目运行本地开发命令。传可执行文件名和参数数组，用途包括构建、测试和类型检查。命令进程以当前用户权限运行，独立于文件撤销。", "command")
	fields := tool.Function.Parameters["properties"].(map[string]any)
	fields["args"] = map[string]any{"type": "array", "items": map[string]string{"type": "string"}, "maxItems": 64}
	fields["cwd"] = map[string]string{"type": "string", "description": "项目内相对目录，默认点"}
	fields["timeoutMs"] = map[string]any{"type": "integer", "minimum": 100, "maximum": 120000}
	fields["purpose"] = map[string]string{"type": "string"}
	return tool
}

func runCommand(ctx context.Context, input task.RunInput, arguments string, emit func(task.Update)) (any, error) {
	var call workspace.CommandInput
	if input.Project == nil || json.Unmarshal([]byte(arguments), &call) != nil {
		return nil, errors.New("命令参数无效或尚未选择项目")
	}
	result, err := workspace.RunCommand(ctx, input.Project.Path, input.Project.DirectoryKey, call)
	if err != nil {
		return nil, err
	}
	emit(task.Update{Command: &result})
	return result, nil
}
