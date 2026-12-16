package live

import (
	"context"
	"encoding/json"
	"errors"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
)

func questionTool() model.Tool {
	t := definition("ask_user", "关键选择需用户决定时提问并等待回答。给出可选项，multiple 表示可多选。", "question", "options")
	props := t.Function.Parameters["properties"].(map[string]any)
	props["options"] = map[string]any{"type": "array", "items": map[string]string{"type": "string"}, "minItems": 2}
	props["multiple"] = map[string]string{"type": "boolean"}
	return t
}
func ask(ctx context.Context, input task.RunInput, raw string) (string, error) {
	var args struct {
		Question string
		Options  []string
		Multiple bool
	}
	if json.Unmarshal([]byte(raw), &args) != nil || args.Question == "" || len(args.Options) < 2 {
		return "", errors.New("需要问题和至少两个选项")
	}
	return input.Ask(ctx, task.ApprovalRequest{Tool: "ask_user", Target: args.Question, Options: args.Options, Multiple: args.Multiple})
}
