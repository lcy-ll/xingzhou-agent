// 第一阶段最终版 IPC 方法分发：Bot / BotChat / BotWork / BotMemory / 项目元数据 / 工作流 / 例行 / SSH 服务器元数据。
package ipc

import (
	"database/sql"
	"errors"
	"strings"
	"time"

	"xingzhou-agent/native/engine-go/internal/bots"
	"xingzhou-agent/native/engine-go/internal/host"
	"xingzhou-agent/native/engine-go/internal/projects"
	"xingzhou-agent/native/engine-go/internal/routines"
	"xingzhou-agent/native/engine-go/internal/ssh"
	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workflows"
)

// SetHostStores 注入第一阶段领域关系表存储实例。
func (s *Server) SetHostStores(stores *host.Stores) {
	s.stores = stores
}

func mapBotErr(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return &task.Error{Code: "not_found", Message: "未找到指定记录"}
	case errors.Is(err, bots.ErrNotFound), errors.Is(err, bots.ErrChatNotFound), errors.Is(err, bots.ErrApprovalNotFound), errors.Is(err, bots.ErrImageNotFound), errors.Is(err, bots.ErrBotFileNotFound):
		return &task.Error{Code: "not_found", Message: err.Error()}
	case errors.Is(err, bots.ErrChatBusy):
		return &task.Error{Code: "busy", Message: err.Error()}
	case errors.Is(err, bots.ErrBotPaused), errors.Is(err, bots.ErrGrantDenied):
		return &task.Error{Code: "forbidden", Message: err.Error()}
	case errors.Is(err, bots.ErrImageUnsupported):
		return &task.Error{Code: "unsupported", Message: err.Error()}
	case errors.Is(err, bots.ErrHandleConflict):
		return &task.Error{Code: "handle_conflict", Message: err.Error()}
	case errors.Is(err, bots.ErrInvalidHandle), errors.Is(err, bots.ErrInvalidName), errors.Is(err, bots.ErrRoleMDTooLong),
		errors.Is(err, bots.ErrInvalidMemory), errors.Is(err, bots.ErrEmptyPrompt), errors.Is(err, bots.ErrInvalidImages), errors.Is(err, workflows.ErrInvalidName),
		errors.Is(err, bots.ErrMainChatLocked), errors.Is(err, bots.ErrInvalidChatName), errors.Is(err, bots.ErrBotFileInvalid),
		errors.Is(err, routines.ErrInvalidName), errors.Is(err, routines.ErrEmptyPrompt), errors.Is(err, routines.ErrInvalidSchedule),
		errors.Is(err, ssh.ErrInvalidHost):
		return &task.Error{Code: "invalid_params", Message: err.Error()}
	default:
		return &task.Error{Code: "internal_error", Message: err.Error()}
	}
}

// dispatchV2 处理第一阶段新增的领域 CRUD 方法；未匹配时返回 handled=false。
func (s *Server) dispatchV2(req request) (any, bool, error) {
	if res, handled, err := s.dispatchWorkflowV2(req); handled {
		return res, true, err
	}
	switch req.Method {
	case "bots.list":
		if s.stores == nil {
			return []bots.Bot{}, true, nil
		}
		items, err := s.stores.Bots.List()
		return items, true, mapBotErr(err)
	case "bots.get":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "not_found", Message: bots.ErrNotFound.Error()}
		}
		item, err := s.stores.Bots.Get(p.ID)
		return item, true, mapBotErr(err)
	case "bots.create":
		p, err := params[bots.CreateInput](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化 Bot。"}
		}
		item, err := s.stores.Bots.Create(p)
		return item, true, mapBotErr(err)
	case "bots.update":
		p, err := params[bots.UpdateInput](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化 Bot。"}
		}
		item, err := s.stores.Bots.Update(p)
		return item, true, mapBotErr(err)
	case "bots.setAvatar":
		p, err := params[struct {
			ID     string      `json:"id"`
			Avatar bots.Avatar `json:"avatar"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化 Bot。"}
		}
		item, err := s.stores.Bots.SetAvatar(p.ID, p.Avatar)
		return item, true, mapBotErr(err)
	case "bots.delete":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return map[string]bool{"deleted": false}, true, nil
		}
		if err := s.stores.Bots.Delete(p.ID); err != nil {
			return nil, true, mapBotErr(err)
		}
		return map[string]any{"deleted": true, "id": p.ID}, true, nil
	case "bots.chats.list":
		p, err := params[struct {
			BotID string `json:"botId"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return []bots.BotChat{}, true, nil
		}
		items, err := s.stores.Bots.ListChats(p.BotID)
		return items, true, mapBotErr(err)
	case "bots.chats.create":
		p, err := params[struct {
			BotID string `json:"botId"`
			Title string `json:"title"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化 Bot 对话。"}
		}
		item, err := s.stores.Bots.CreateChat(p.BotID, p.Title)
		return item, true, mapBotErr(err)
	case "bots.chat.rename":
		p, err := params[struct {
			BotID  string `json:"botId"`
			ChatID string `json:"chatId"`
			Title  string `json:"title"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		item, err := s.stores.BotChat.RenameChat(p.BotID, p.ChatID, p.Title)
		return item, true, mapBotErr(err)
	case "bots.chat.archive":
		p, err := params[struct {
			BotID    string `json:"botId"`
			ChatID   string `json:"chatId"`
			Archived bool   `json:"archived"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		item, err := s.stores.BotChat.SetChatArchived(p.BotID, p.ChatID, p.Archived)
		return item, true, mapBotErr(err)
	case "bots.chat.delete":
		p, err := params[struct {
			BotID  string `json:"botId"`
			ChatID string `json:"chatId"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		if err := s.stores.BotChat.DeleteChat(p.BotID, p.ChatID); err != nil {
			return nil, true, mapBotErr(err)
		}
		return map[string]any{"deleted": true, "chatId": p.ChatID}, true, nil
	case "bots.files.list":
		p, err := params[struct {
			BotID string `json:"botId"`
			Dir   string `json:"dir"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return []any{}, true, nil
		}
		entries, err := s.stores.BotChat.ListWorkspaceFiles(p.BotID, p.Dir)
		return entries, true, mapBotErr(err)
	case "bots.files.read":
		p, err := params[struct {
			BotID string `json:"botId"`
			Path  string `json:"path"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		content, err := s.stores.BotChat.ReadWorkspaceFile(p.BotID, p.Path)
		if err != nil {
			return nil, true, mapBotErr(err)
		}
		return map[string]any{"path": p.Path, "content": content}, true, nil
	case "bots.work.list", "bot.work.list":
		p, err := params[struct {
			BotID string `json:"botId"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return []bots.BotWork{}, true, nil
		}
		items, err := s.stores.Bots.ListWork(p.BotID)
		return items, true, mapBotErr(err)
	case "bot.chat.history":
		p, err := params[struct {
			BotID    string `json:"botId"`
			ChatID   string `json:"chatId"`
			AfterSeq int    `json:"afterSeq"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		res, err := s.stores.BotChat.History(p.BotID, p.ChatID, p.AfterSeq)
		return res, true, mapBotErr(err)
	case "bot.chat.send":
		p, err := params[struct {
			BotID  string            `json:"botId"`
			ChatID string            `json:"chatId"`
			Text   string            `json:"text"`
			Images []task.ImageInput `json:"images"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		res, err := s.stores.BotChat.Send(p.BotID, p.ChatID, p.Text, p.Images...)
		return res, true, mapBotErr(err)
	case "bots.chat.setModel":
		p, err := params[struct {
			BotID   string `json:"botId"`
			ChatID  string `json:"chatId"`
			ModelID string `json:"modelId"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		res, err := s.stores.BotChat.SetChatModel(p.BotID, p.ChatID, p.ModelID)
		return res, true, mapBotErr(err)
	case "bot.chat.image":
		p, err := params[struct {
			BotID   string `json:"botId"`
			ChatID  string `json:"chatId"`
			ImageID string `json:"imageId"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		res, err := s.stores.BotChat.Image(p.BotID, p.ChatID, p.ImageID)
		return res, true, mapBotErr(err)
	case "bot.approval.respond":
		p, err := params[struct {
			BotID      string `json:"botId"`
			ApprovalID string `json:"approvalId"`
			Decision   string `json:"decision"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		allow := p.Decision == "allow" || p.Decision == "allow_once"
		if !allow && p.Decision != "deny" {
			return nil, true, &task.Error{Code: "invalid_params", Message: "审批决策只能是 allow 或 deny。"}
		}
		if err := s.stores.BotChat.ResolveApproval(p.ApprovalID, allow); err != nil {
			return nil, true, mapBotErr(err)
		}
		return map[string]any{"resolved": true, "approvalId": p.ApprovalID, "decision": p.Decision}, true, nil
	case "bot.chat.cancel":
		p, err := params[struct {
			BotID  string `json:"botId"`
			ChatID string `json:"chatId"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 Bot 主对话。"}
		}
		res, err := s.stores.BotChat.Cancel(p.BotID, p.ChatID)
		return res, true, mapBotErr(err)
	case "sessions.list":
		p, err := params[struct {
			Kind        string `json:"kind"`
			ProjectPath string `json:"projectPath"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return []bots.SessionRecord{}, true, nil
		}
		items, err := s.stores.BotChat.ListSessions(p.Kind, p.ProjectPath)
		return items, true, mapBotErr(err)
	case "sessions.get":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "not_found", Message: bots.ErrNotFound.Error()}
		}
		detail, err := s.stores.BotChat.GetSession(p.ID)
		return detail, true, mapBotErr(err)
	case "bots.memory.list":
		p, err := params[struct {
			BotID string `json:"botId"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return []bots.BotMemory{}, true, nil
		}
		items, err := s.stores.Bots.ListMemory(p.BotID)
		return items, true, mapBotErr(err)
	case "bots.memory.add":
		p, err := params[struct {
			BotID       string  `json:"botId"`
			Scope       string  `json:"scope"`
			ProjectPath *string `json:"projectPath"`
			Kind        string  `json:"kind"`
			Text        string  `json:"text"`
			Source      string  `json:"source"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化记忆。"}
		}
		item, err := s.stores.Bots.AddMemory(p.BotID, p.Scope, p.ProjectPath, p.Kind, p.Text, p.Source)
		return item, true, mapBotErr(err)
	case "bots.memory.delete":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return map[string]bool{"deleted": false}, true, nil
		}
		if err := s.stores.Bots.DeleteMemory(p.ID); err != nil {
			return nil, true, mapBotErr(err)
		}
		return map[string]any{"deleted": true, "id": p.ID}, true, nil
	case "projects.meta.list":
		if s.stores == nil {
			return []projects.Meta{}, true, nil
		}
		items, err := s.stores.Projects.List()
		return items, true, mapBotErr(err)
	case "projects.meta.upsert":
		p, err := params[projects.Meta](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化项目元数据。"}
		}
		item, err := s.stores.Projects.Upsert(p)
		return item, true, mapBotErr(err)
	case "workflows.list":
		if s.stores == nil {
			return []any{}, true, nil
		}
		items, err := s.stores.Workflows.List()
		return items, true, mapBotErr(err)
	case "workflows.create":
		p, err := params[struct {
			Name   string `json:"name"`
			YAML   string `json:"yaml"`
			Source string `json:"source"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化工作流。"}
		}
		item, err := s.stores.Workflows.Create(p.Name, p.YAML, p.Source)
		return item, true, mapBotErr(err)
	case "workflows.update":
		p, err := params[struct {
			ID      string  `json:"id"`
			Name    string  `json:"name"`
			YAML    *string `json:"yaml"`
			Enabled *bool   `json:"enabled"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化工作流。"}
		}
		item, err := s.stores.Workflows.Update(p.ID, p.Name, p.YAML, p.Enabled)
		return item, true, mapBotErr(err)
	case "workflows.delete":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return map[string]bool{"deleted": false}, true, nil
		}
		return map[string]bool{"deleted": true}, true, mapBotErr(s.stores.Workflows.Delete(p.ID))
	case "workflows.tasks.list":
		p, err := params[struct {
			ProjectPath string `json:"projectPath"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return []any{}, true, nil
		}
		items, err := s.stores.Workflows.ListTasks(p.ProjectPath)
		return items, true, mapBotErr(err)
	case "routines.list":
		if s.stores == nil {
			return []routines.Routine{}, true, nil
		}
		items, err := s.stores.Routines.List()
		return items, true, mapBotErr(err)
	case "routines.upsert":
		p, err := params[routines.Routine](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化例行任务。"}
		}
		item, err := s.stores.Routines.Upsert(p)
		return item, true, mapBotErr(err)
	case "routines.delete":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return map[string]bool{"deleted": false}, true, nil
		}
		return map[string]bool{"deleted": true}, true, mapBotErr(s.stores.Routines.Delete(p.ID))
	case "routines.next":
		p, err := params[struct {
			Schedule string `json:"schedule"`
			From     string `json:"from"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		var from time.Time
		if strings.TrimSpace(p.From) != "" {
			if parsed, parseErr := time.Parse(time.RFC3339, strings.TrimSpace(p.From)); parseErr == nil {
				from = parsed
			}
		}
		runs, nextErr := routines.NextRuns(p.Schedule, from, 3)
		if nextErr != nil {
			return map[string]any{"valid": false, "error": nextErr.Error(), "nextRuns": []string{}}, true, nil
		}
		list := make([]string, 0, len(runs))
		for _, t := range runs {
			list = append(list, t.Format(time.RFC3339))
		}
		return map[string]any{"valid": true, "nextRuns": list}, true, nil
	case "routines.run":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.Routines == nil || s.stores.BotChat == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持手动运行例行任务。"}
		}
		r, getErr := s.stores.Routines.Get(p.ID)
		if getErr != nil {
			return nil, true, mapBotErr(getErr)
		}
		kind, _ := r.Target["kind"].(string)
		botID, _ := r.Target["botId"].(string)
		if kind != "bot" || strings.TrimSpace(botID) == "" {
			return nil, true, &task.Error{Code: "invalid_params", Message: "该例行任务未指定执行 Bot，无法运行。"}
		}
		_, dispatchErr := s.stores.BotChat.SendRoutineWithOptions(botID, r.Prompt, bots.RoutineRunOptionsFromTarget(r.Target))
		r = routines.RecordRun(r, "manual", dispatchErr)
		saved, saveErr := s.stores.Routines.Upsert(r)
		return saved, true, mapBotErr(saveErr)
	case "ssh.servers.list":
		if s.stores == nil {
			return []ssh.Server{}, true, nil
		}
		items, err := s.stores.SSH.ListServers()
		return items, true, mapBotErr(err)
	case "ssh.servers.upsert":
		p, err := params[ssh.Server](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持持久化 SSH 服务器。"}
		}
		item, err := s.stores.SSH.UpsertServer(p)
		return item, true, mapBotErr(err)
	case "ssh.servers.delete":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil {
			return map[string]bool{"deleted": false}, true, nil
		}
		return map[string]bool{"deleted": true}, true, mapBotErr(s.stores.SSH.DeleteServer(p.ID))
	default:
		return s.dispatchSSH(req)
	}
}
