// 核心业务 IPC 方法分发：处理版本握手、项目、会话、消息、任务控制、文件编辑与团队协作等同步路由请求。
package ipc

import (
	"encoding/json"

	"xingzhou-agent/native/engine-go/internal/task"
)

type pageParams struct {
	Cursor string `json:"cursor"`
	Limit  int    `json:"limit"`
}

type chatParams struct {
	ChatID string `json:"chatId"`
}

type taskParams struct {
	TaskID string `json:"taskId"`
}

type eventParams struct {
	TaskID   string `json:"taskId"`
	AfterSeq int    `json:"afterSeq"`
	Limit    int    `json:"limit"`
}

type subscribeParams struct {
	TaskID   string `json:"taskId"`
	AfterSeq int    `json:"afterSeq"`
}

// dispatch 在 IPC 主循环内同步分发核心业务请求，要求调用前已完成 hello 协议握手。
func (s *Server) dispatch(req request) (any, error) {
	switch req.Method {
	case "hello":
		p, err := params[struct {
			Version int `json:"protocolVersion"`
		}](req)
		if err != nil {
			return nil, err
		}
		if p.Version != ProtocolVersion {
			return nil, &task.Error{Code: "version_mismatch", Message: "协议版本不兼容。",
				Details: map[string]int{"supportedProtocolVersion": ProtocolVersion}}
		}
		s.ready = true
		mock := s.mode == "mock"
		canSend := len(s.service.Models()) != 0
		return map[string]any{
			"protocolVersion": ProtocolVersion, "engineVersion": s.version, "mode": s.mode,
			"capabilities": map[string]bool{
				"projects": true, "chats": true, "taskEvents": true, "chatSend": canSend, "images": hasImageModel(s.service.Models()),
				"modelSettings": canSend, "search": mock || s.service.SearchEnabled(), "fileResults": true, "undo": true,
				"persistence": !mock, "realExecution": !mock,
				"providerSettings": s.config != nil, "tokenUsage": !mock, "commandExecution": !mock,
				"fileEditor": !mock, "contextInsights": true, "projectBots": !mock, "artifacts": true, "werewolf": !mock,
			},
			"limits": map[string]int{
				"maxFrameBytes": MaxFrameBytes, "maxImagesPerMessage": task.MaxImages,
				"maxImageBytes": task.MaxImageBytes, "maxTextBytes": task.MaxTextBytes, "maxPageSize": task.MaxPageSize,
			},
		}, nil
	case "project.list":
		if _, err := params[struct{}](req); err != nil {
			return nil, err
		}
		return s.service.Projects(), nil
	case "project.add":
		p, err := params[struct {
			Path string `json:"path"`
			Name string `json:"name"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.AddProject(p.Path, p.Name)
	case "project.rename":
		p, err := params[struct {
			ProjectID string `json:"projectId"`
			Name      string `json:"name"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.RenameProject(p.ProjectID, p.Name)
	case "project.remove":
		p, err := params[struct {
			ProjectID string `json:"projectId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.RemoveProject(p.ProjectID)
	case "project.listFiles":
		p, err := params[struct {
			ProjectID string `json:"projectId"`
			Dir       string `json:"dir"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.ListProjectFiles(p.ProjectID, p.Dir)
	case "editor.list", "editor.open", "editor.preview", "editor.save", "editor.undo":
		p, err := params[task.EditorInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.EditFile(req.Method, p)
	case "bot.create":
		p, err := params[task.BotInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.CreateBot(p)
	case "bot.setModel":
		p, err := params[struct{ ChatID, ModelID string }](req)
		if err != nil {
			return nil, err
		}
		return s.service.SetBotModel(p.ChatID, p.ModelID)
	case "bot.team.start":
		p, err := params[task.TeamInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.StartTeam(p)
	case "bot.team.list":
		p, err := params[struct{ ProjectID string }](req)
		if err != nil {
			return nil, err
		}
		return s.service.Teams(p.ProjectID), nil
	case "bot.team.history":
		p, err := params[struct{ ProjectID string }](req)
		if err != nil {
			return nil, err
		}
		return s.service.TeamHistory(p.ProjectID), nil
	case "bot.team.cancel":
		p, err := params[struct{ TeamID string }](req)
		if err != nil {
			return nil, err
		}
		return s.service.CancelTeam(p.TeamID)
	case "bot.team.retryStep":
		p, err := params[struct {
			TeamID    string `json:"teamId"`
			StepIndex int    `json:"stepIndex"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.RetryTeamStep(p.TeamID, p.StepIndex)
	case "bot.team.rework":
		p, err := params[struct {
			TeamID   string `json:"teamId"`
			Feedback string `json:"feedback"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.ReworkTeam(p.TeamID, p.Feedback)
	case "bot.team.accept":
		p, err := params[struct {
			TeamID string `json:"teamId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.AcceptTeam(p.TeamID)
	case "bot.team.pause":
		p, err := params[struct {
			TeamID string `json:"teamId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.PauseTeam(p.TeamID)
	case "bot.team.resume":
		p, err := params[struct {
			TeamID string `json:"teamId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.ResumeTeam(p.TeamID)
	case "bot.team.note":
		p, err := params[struct {
			TeamID string `json:"teamId"`
			Text   string `json:"text"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.AddTeamNote(p.TeamID, p.Text)
	case "bot.group.list":
		if _, err := params[struct{}](req); err != nil {
			return nil, err
		}
		return s.service.Groups(), nil
	case "bot.group.create":
		p, err := params[task.GroupInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.CreateGroup(p)
	case "bot.group.update":
		p, err := params[task.GroupUpdateInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.UpdateGroup(p)
	case "bot.group.delete":
		p, err := params[struct {
			GroupID string `json:"groupId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.DeleteGroup(p.GroupID)
	case "bot.group.get":
		p, err := params[struct {
			GroupID string `json:"groupId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.GroupDetail(p.GroupID)
	case "bot.group.send":
		p, err := params[task.GroupSendInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.SendGroupMessage(p)
	case "bot.group.discussion":
		p, err := params[task.GroupDiscussionControlInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.ControlGroupDiscussion(p)
	case "bot.group.compact":
		p, err := params[struct {
			GroupID string `json:"groupId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.CompactGroup(p.GroupID)
	case "bot.group.retry":
		p, err := params[task.GroupRetryInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.RetryGroupMessage(p)
	case "bot.group.react":
		p, err := params[task.GroupReactInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.ReactGroupTurn(p)
	case "bot.werewolf.get":
		p, err := params[struct {
			GroupID string `json:"groupId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.Werewolf(p.GroupID)
	case "bot.werewolf.start":
		p, err := params[struct {
			GroupID string `json:"groupId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.StartWerewolf(p.GroupID)
	case "bot.werewolf.stop":
		p, err := params[struct {
			GroupID string `json:"groupId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.StopWerewolf(p.GroupID)
	case "chat.react":
		p, err := params[struct {
			ChatID    string `json:"chatId"`
			MessageID string `json:"messageId"`
			Reaction  string `json:"reaction"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.ReactMessage(p.ChatID, p.MessageID, p.Reaction)
	case "chat.create":
		p, err := params[struct {
			ProjectID *string `json:"projectId"`
			Hidden    bool    `json:"hidden"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.CreateChatWithOptions(p.ProjectID, p.Hidden)
	case "chat.get":
		p, err := params[chatParams](req)
		if err != nil {
			return nil, err
		}
		return s.service.Chat(p.ChatID)
	case "chat.setProject":
		p, err := params[struct {
			ChatID    string          `json:"chatId"`
			ProjectID json.RawMessage `json:"projectId"`
		}](req)
		if err != nil {
			return nil, err
		}
		var project *string
		if len(p.ProjectID) == 0 || json.Unmarshal(p.ProjectID, &project) != nil {
			return nil, &task.Error{Code: "invalid_params", Message: "请提供 projectId，清除项目时传 null。"}
		}
		return s.service.SetProject(p.ChatID, project)
	case "chat.rename":
		p, err := params[struct {
			ChatID string `json:"chatId"`
			Title  string `json:"title"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.RenameChat(p.ChatID, p.Title)
	case "chat.setPinned":
		p, err := params[struct {
			ChatID string `json:"chatId"`
			Pinned bool   `json:"pinned"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.SetChatPinned(p.ChatID, p.Pinned)
	case "chat.setArchived":
		p, err := params[struct {
			ChatID   string `json:"chatId"`
			Archived bool   `json:"archived"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.SetChatArchived(p.ChatID, p.Archived)
	case "chat.setUnread":
		p, err := params[struct {
			ChatID string `json:"chatId"`
			Unread bool   `json:"unread"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.SetChatUnread(p.ChatID, p.Unread)
	case "chat.fork":
		p, err := params[struct {
			ChatID, TaskID string
			Rollback       bool
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.ForkAt(p.ChatID, p.TaskID, p.Rollback)
	case "chat.delete":
		p, err := params[chatParams](req)
		if err != nil {
			return nil, err
		}
		return s.service.DeleteChat(p.ChatID)
	case "chat.list":
		p, err := params[pageParams](req)
		if err != nil {
			return nil, err
		}
		return s.service.Chats(p.Cursor, p.Limit)
	case "chat.messages":
		p, err := params[struct {
			chatParams
			pageParams
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.Messages(p.ChatID, p.Cursor, p.Limit)
	case "chat.artifacts":
		p, err := params[chatParams](req)
		if err != nil {
			return nil, err
		}
		return s.service.Artifacts(p.ChatID)
	case "chat.send":
		p, err := params[task.SendInput](req)
		if err != nil {
			return nil, err
		}
		return s.service.Send(p)
	case "task.retryDraft":
		p, err := params[struct {
			ChatID string `json:"chatId"`
			TaskID string `json:"taskId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.GetRetryDraft(p.ChatID, p.TaskID)
	case "image.get":
		p, err := params[struct {
			ChatID  string `json:"chatId"`
			ImageID string `json:"imageId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.Image(p.ChatID, p.ImageID)
	case "agents.list":
		if _, err := params[struct{}](req); err != nil {
			return nil, err
		}
		return s.service.Agents(), nil
	case "model.list", "model.settings.get":
		if _, err := params[struct{}](req); err != nil {
			return nil, err
		}
		if req.Method == "model.list" {
			return s.service.Models(), nil
		}
		return s.service.Settings(), nil
	case "model.settings.set":
		p, err := params[struct {
			ModelID string `json:"modelId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.SetModel(p.ModelID)
	case "context.insights":
		p, err := params[struct {
			ChatID string `json:"chatId"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.ContextInsights(p.ChatID)
	case "task.events":
		p, err := params[eventParams](req)
		if err != nil {
			return nil, err
		}
		return s.service.Events(p.TaskID, p.AfterSeq, p.Limit)
	case "task.subscribe":
		p, err := params[subscribeParams](req)
		if err != nil {
			return nil, err
		}
		page, err := s.service.Events(p.TaskID, p.AfterSeq, 1)
		if err != nil {
			return nil, err
		}
		s.subscriptions[p.TaskID] = p.AfterSeq
		return map[string]any{"taskId": p.TaskID, "afterSeq": p.AfterSeq,
			"firstAvailableSeq": page.FirstAvailableSeq, "lastSeq": page.LastSeq}, nil
	case "task.undoFile":
		p, err := params[struct{ TaskID, Path string }](req)
		if err != nil {
			return nil, err
		}
		return s.service.UndoFile(p.TaskID, p.Path)
	case "task.steer":
		p, err := params[struct{ TaskID, Text string }](req)
		if err != nil {
			return nil, err
		}
		return s.service.Steer(p.TaskID, p.Text)
	case "task.answer":
		p, err := params[struct {
			TaskID, QuestionID string
			Answers            []string
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.Answer(p.TaskID, p.QuestionID, p.Answers)
	case "task.approve":
		p, err := params[struct {
			TaskID     string `json:"taskId"`
			ApprovalID string `json:"approvalId"`
			Decision   string `json:"decision"`
		}](req)
		if err != nil {
			return nil, err
		}
		return s.service.Approve(p.TaskID, p.ApprovalID, p.Decision)
	case "task.unsubscribe", "task.get", "task.cancel", "task.result", "task.undo":
		p, err := params[taskParams](req)
		if err != nil {
			return nil, err
		}
		return s.taskAction(req.Method, p.TaskID)
	default:
		if res, handled, err := s.dispatchV2(req); handled {
			return res, err
		}
		return nil, &task.Error{Code: "unknown_method", Message: "引擎不支持该请求方法。"}
	}
}

// hasImageModel 检查已加载模型列表中是否存在支持图像输入的模型，用于握手能力声明。
func hasImageModel(models []task.Model) bool {
	for _, item := range models {
		if item.SupportsImage {
			return true
		}
	}
	return false
}

// taskAction 处理单任务快捷操作（查询快照、取消、取结果、整任务撤销及取消事件订阅）。
func (s *Server) taskAction(method, id string) (any, error) {
	switch method {
	case "task.get":
		return s.service.Snapshot(id)
	case "task.cancel":
		return s.service.Cancel(id)
	case "task.result":
		return s.service.Result(id)
	case "task.undo":
		return s.service.Undo(id)
	default:
		_, existed := s.subscriptions[id]
		delete(s.subscriptions, id)
		return map[string]bool{"unsubscribed": existed}, nil
	}
}
