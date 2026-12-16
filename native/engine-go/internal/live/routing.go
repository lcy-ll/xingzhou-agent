package live

import (
	"context"
	"strings"
	"time"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/settings"
)

type route struct {
	client   *model.Client
	selected settings.Model
	options  model.StreamOptions
}

func (r *Runner) route(id string) (route, error) {
	client, m, err := r.settings.ModelClient(id)
	return route{client, m, model.StreamOptions{ReasoningEffort: m.ReasoningEffort, MaxOutputTokens: m.MaxOutputTokens}}, err
}

func (r route) stream(ctx context.Context, msgs []model.Message, tools []model.Tool, emit func(string), usage func(model.Usage), progress func(model.StreamProgress)) (string, []model.Call, string, error) {
	stream := r.client.StreamWithProgress
	if r.selected.UseResponsesAPI {
		stream = r.client.StreamResponsesWithProgress
	}
	return stream(ctx, r.selected.ID, r.options, msgs, tools, emit, usage, progress)
}

func (r route) summarize(ctx context.Context, instruction, content string) string {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	text, _, _, err := r.stream(ctx, []model.Message{{Role: "system", Content: instruction}, {Role: "user", Content: content}}, nil, func(string) {}, func(model.Usage) {}, nil)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(text)
}
func hasPictures(messages []model.Message) bool {
	for _, m := range messages {
		if _, ok := m.Content.([]model.Part); ok {
			return true
		}
	}
	return false
}
