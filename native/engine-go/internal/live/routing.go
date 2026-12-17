// routing.go 封装模型路由（主模型、辅助模型、备用回退模型）的流式调用与短摘要辅助能力。
package live

import (
	"context"
	"strings"
	"time"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/settings"
)

// route 绑定一个已解析的模型客户端、模型配置与默认流式选项。
type route struct {
	client   *model.Client
	selected settings.Model
	options  model.StreamOptions
}

// route 按统一模型 ID 构造可直接发起请求的模型路由。
func (r *Runner) route(id string) (route, error) {
	client, m, err := r.settings.ModelClient(id)
	return route{client, m, model.StreamOptions{ReasoningEffort: m.ReasoningEffort, MaxOutputTokens: m.MaxOutputTokens}}, err
}

// stream 按模型的 API 类型自动分派到 Chat Completions 或 Responses API 流式接口。
func (r route) stream(ctx context.Context, msgs []model.Message, tools []model.Tool, emit func(string), usage func(model.Usage), progress func(model.StreamProgress)) (string, []model.Call, string, error) {
	stream := r.client.StreamWithProgress
	if r.selected.UseResponsesAPI {
		stream = r.client.StreamResponsesWithProgress
	}
	return stream(ctx, r.selected.ID, r.options, msgs, tools, emit, usage, progress)
}

// summarize 使用 15 秒短超时发起无工具摘要请求（用于生成标题或提炼早期记忆），失败时静默返回空串。
func (r route) summarize(ctx context.Context, instruction, content string) string {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	text, _, _, err := r.stream(ctx, []model.Message{{Role: "system", Content: instruction}, {Role: "user", Content: content}}, nil, func(string) {}, func(model.Usage) {}, nil)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(text)
}
// hasPictures 检查消息列表中是否包含多模态图片片段，用于判断能否安全回退到纯文本模型。
func hasPictures(messages []model.Message) bool {
	for _, m := range messages {
		if _, ok := m.Content.([]model.Part); ok {
			return true
		}
	}
	return false
}
