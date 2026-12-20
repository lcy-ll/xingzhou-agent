// 配置与外围能力 IPC 请求处理：将模型提供商、CLI 引擎、Git、定时任务与存储等耗时方法路由到独立协程执行。
package ipc

import (
	"context"
	"time"

	"xingzhou-agent/native/engine-go/internal/agentcli"
	"xingzhou-agent/native/engine-go/internal/computer"
	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

// configMethod 判断请求方法是否属于配置/外围 I/O 类，这类方法会放入受限并发池异步执行以免阻塞主事件循环。
func configMethod(name string) bool {
	switch name {
	case "cli.list", "cli.save", "cli.remove", "bot.team.worktree", "computer.permissions", "computer.openSettings", "computer.abort", "computer.preview", "computer.apps", "schedule.list", "schedule.save", "schedule.due", "git.workspace", "storage.info", "storage.clean", "project.paths", "agent.get", "agent.set", "config.get", "provider.save", "provider.remove", "provider.test", "provider.models", "search.settings.set", "workspace.root.set":
		return true
	default:
		return false
	}
}

// respondConfig 在独立协程中执行配置类请求，释放并发槽位并将响应投递回主循环统一写出。
func (s *Server) respondConfig(ctx context.Context, req request, reply response) {
	defer s.pending.Done()
	defer func() { <-s.slots }()
	defer func() {
		if recovered := recover(); recovered != nil {
			reply.Result = nil
			reply.Error = &task.Error{Code: "internal_error", Message: "引擎处理设置请求时发生内部错误，请重试。"}
			select {
			case s.completed <- reply:
			case <-ctx.Done():
			}
		}
	}()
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

// requestConfig 分发并执行配置、提供商探测、CLI 检测、Git 工作区及定时任务等具体业务请求。
func (s *Server) requestConfig(ctx context.Context, req request) (any, error) {
	switch req.Method {
	case "cli.list":
		return map[string]any{"engines": s.config.CLIEngines(), "detected": agentcli.Detect(ctx)}, nil
	case "cli.save":
		input, err := params[struct {
			ProjectID string          `json:"projectId"`
			Engine    agentcli.Config `json:"engine"`
		}](req)
		if err != nil {
			return nil, err
		}
		for _, project := range s.service.Projects() {
			if project.ID == input.ProjectID {
				probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
				defer cancel()
				cfg, err := agentcli.Probe(probeCtx, input.Engine, project.Path)
				if err != nil {
					return nil, &task.Error{Code: "cli_error", Message: err.Error()}
				}
				return s.config.SaveCLI(cfg)
			}
		}
		return nil, &task.Error{Code: "not_found", Message: "未找到用于检测 CLI 的项目。"}
	case "cli.remove":
		input, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.config.RemoveCLI(input.ID)
	case "bot.team.worktree":
		input, err := params[struct {
			TeamID string `json:"teamId"`
			Action string `json:"action"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.TeamWorktreeAction(ctx, input.TeamID, input.Action)
	case "computer.permissions":
		input, err := params[struct {
			Prompt bool `json:"prompt"`
		}](req)
		if err != nil {
			return nil, err
		}
		perms := computer.CheckPermissions(input.Prompt)
		return map[string]any{
			"permissions":        perms,
			"defaultBlockedApps": computer.DefaultBlockedApps,
		}, nil
	case "computer.openSettings":
		input, err := params[struct {
			Kind string `json:"kind"`
		}](req)
		if err != nil {
			return nil, err
		}
		if err := computer.OpenPermissionSettings(input.Kind); err != nil {
			return nil, &task.Error{Code: "unsupported", Message: err.Error()}
		}
		return map[string]any{"ok": true}, nil
	case "computer.abort":
		computer.TriggerEmergencyStop()
		computer.ClearPreview()
		cancelled := s.service.CancelAllActive()
		return map[string]any{"aborted": true, "cancelledTasks": cancelled}, nil
	case "computer.preview":
		input, err := params[struct {
			Since int64 `json:"since"`
		}](req)
		if err != nil {
			return nil, err
		}
		return computer.PreviewSince(input.Since), nil
	case "computer.apps":
		if _, err := params[struct{}](req); err != nil {
			return nil, err
		}
		return map[string]any{"apps": computer.ListInstalledApps()}, nil
	case "schedule.list", "schedule.save", "schedule.due":
		input, err := params[struct{ Jobs []settings.Schedule }](req)
		if err != nil {
			return nil, err
		}
		return s.config.Schedules(req.Method, input.Jobs, time.Now())
	case "storage.info", "storage.clean":
		return s.config.Storage(ctx, req.Method == "storage.clean")
	case "git.workspace":
		input, err := params[workspace.GitInput](req)
		if err != nil {
			return nil, err
		}
		for _, project := range s.service.Projects() {
			if project.ID == input.ProjectID {
				result, err := workspace.Repository(ctx, project.Path, s.config.ProfileDir(), input)
				if err != nil {
					return nil, &task.Error{Code: "git_error", Message: err.Error()}
				}
				if input.Action == "suggest" {
					if result.Diff == "" {
						return nil, &task.Error{Code: "invalid_params", Message: "请先暂存要提交的修改。"}
					}
					m := s.service.Settings().ModelID
					if m == nil {
						return nil, &task.Error{Code: "model_error", Message: "请先选择模型。"}
					}
					result.Suggestion, err = s.config.CommitMessage(ctx, *m, result.Diff)
					return result, err
				}
				if input.Action == "worktree" {
					return s.service.AddProject(result.Path, project.Name+" · "+input.Branch)
				}
				return result, nil
			}
		}
		return nil, &task.Error{Code: "not_found", Message: "未找到项目。"}
	case "project.paths":
		p, err := params[struct{ ProjectID string }](req)
		if err != nil {
			return nil, err
		}
		return s.service.ProjectPaths(ctx, p.ProjectID)
	case "agent.get":
		return s.config.Agent()
	case "agent.set":
		cfg, err := params[settings.Agent](req)
		if err != nil {
			return nil, err
		}
		return s.config.SaveAgent(cfg)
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
