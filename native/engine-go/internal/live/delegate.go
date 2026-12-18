// delegate.go 定义并执行 delegate_bot 工具，实现同项目下跨 Bot 的只读或编辑协作委派。
package live

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
)

// delegateBotTool 构造 delegate_bot 工具的 JSON Schema 声明。
func delegateBotTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "delegate_bot",
			Description: "将明确的子任务委派给当前项目下已配置的另一个 Bot（可使用不同模型或本地 CLI），在其独立会话中执行并回传结构化结论与修改文件列表。仅当用户明确要求其他 Bot 协作/审查时才可使用；用户要求你自己完成或禁止委派时不得调用，也不得主动把普通任务转派出去。每次调用都会弹审批卡展示目标 Bot 与模型并等待用户确认；用户点名了目标时必须选择指定 Bot，用户拒绝后不得重试。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"bot":      map[string]string{"type": "string", "description": "目标项目 Bot 的名称或会话 ID（来自系统提示中列出的可用项目 Bot）"},
					"goal":     map[string]string{"type": "string", "description": "清晰、自包含的子任务说明与期望返回的要点"},
					"readOnly": map[string]any{"type": "boolean", "description": "是否限制为只读调查/审查（默认 true；仅当明确需要该 Bot 直接改代码时设为 false）"},
				},
				"required":             []string{"bot", "goal"},
				"additionalProperties": false,
			},
		},
	}
}

// runDelegateBot 校验委派参数并在只读计划模式下强制降级为只读，随后调用宿主回调执行目标 Bot。
func runDelegateBot(ctx context.Context, input task.RunInput, rawArgs string, emit func(task.Update)) (map[string]any, error) {
	if input.DelegateBot == nil {
		return nil, errors.New("当前任务不支持委派项目 Bot")
	}
	var args struct {
		Bot      string `json:"bot"`
		Goal     string `json:"goal"`
		ReadOnly *bool  `json:"readOnly"`
	}
	if err := json.Unmarshal([]byte(rawArgs), &args); err != nil {
		return nil, errors.New("delegate_bot 参数无效")
	}
	botRef := strings.TrimSpace(args.Bot)
	goal := strings.TrimSpace(args.Goal)
	if botRef == "" || goal == "" {
		return nil, errors.New("bot 与 goal 均不能为空")
	}
	readOnly := true
	if args.ReadOnly != nil {
		readOnly = *args.ReadOnly
	}
	if input.PlanOnly {
		readOnly = true
	}
	modeLabel := "只读协作"
	if !readOnly {
		modeLabel = "编辑协作"
	}
	emit(task.Update{Activity: &task.Activity{
		Phase:  "tool",
		Label:  "委派项目 Bot 协作",
		Tool:   "delegate_bot",
		Detail: fmt.Sprintf("%s（%s）· %s", botRef, modeLabel, clipRunes(goal, 48)),
	}})
	res, err := input.DelegateBot(ctx, botRef, goal, readOnly)
	if err != nil {
		return nil, err
	}
	out := map[string]any{
		"botName": res.BotName,
		"chatId":  res.ChatID,
		"taskId":  res.TaskID,
		"status":  res.Status,
		"summary": res.Summary,
		"files":   res.Files,
	}
	if res.Usage != nil {
		out["usage"] = res.Usage
	}
	return out, nil
}
