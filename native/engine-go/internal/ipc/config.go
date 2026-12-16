package ipc

import (
	"context"

	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/task"
)

func configMethod(name string) bool {
	switch name {
	case "config.get", "provider.save", "provider.remove", "provider.test", "provider.models", "search.settings.set", "workspace.root.set":
		return true
	default:
		return false
	}
}

func (s *Server) respondConfig(ctx context.Context, req request, reply response) {
	defer s.pending.Done()
	defer func() { <-s.slots }()
	result, err := s.requestConfig(ctx, req)
	if err != nil {
		reply.Error = task.ProtocolError(err)
	} else {
		reply.Result = result
	}
	select {
	case s.completed <- reply:
	case <-ctx.Done():
	}
}

func (s *Server) requestConfig(ctx context.Context, req request) (any, error) {
	switch req.Method {
	case "config.get":
		if _, err := params[struct{}](req); err != nil {
			return nil, err
		}
		return s.config.Get(), nil
	case "provider.save":
		input, err := params[settings.ProviderInput](req)
		if err != nil {
			return nil, err
		}
		return s.config.SaveProvider(input)
	case "provider.remove":
		input, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.config.RemoveProvider(input.ID)
	case "search.settings.set":
		input, err := params[settings.Search](req)
		if err != nil {
			return nil, err
		}
		return s.config.SetSearch(input)
	case "workspace.root.set":
		input, err := params[struct {
			Root string `json:"root"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.config.SetWorkspaceRoot(input.Root)
	case "provider.test", "provider.models":
		input, err := params[settings.ProbeInput](req)
		if err != nil {
			return nil, err
		}
		models, err := s.config.Probe(ctx, input)
		if err != nil {
			return nil, err
		}
		if req.Method == "provider.test" {
			return map[string]any{"ok": true, "modelCount": len(models), "modelIds": models}, nil
		}
		return map[string]any{"modelIds": models}, nil
	default:
		return nil, &task.Error{Code: "unknown_method", Message: "未知的设置请求。"}
	}
}
