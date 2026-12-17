package task

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type pendingApproval struct {
	req ApprovalRequest
	ch  chan string
}

type approvalResolvedData struct {
	ApprovalID string `json:"approvalId"`
	Decision   string `json:"decision"`
}

type runState struct {
	record          Record
	chat            *chatState
	user            *Message
	assistant       *Message
	inputHash       [32]byte
	cancel          context.CancelFunc
	result          Result
	events          []Event
	lastSeq         int
	clientMessageID string
	steering        []string
	closing         bool
	pendingApproval *pendingApproval
	draft           *ComposerDraft
	retryTaskID     string
	planOnly        bool
	scenario        string
	effectsTracked  bool
	delegated       bool
}

type statusData struct {
	Status        string `json:"status"`
	Error         *Error `json:"error,omitempty"`
	DurationMS    *int64 `json:"durationMs,omitempty"`
	ToolStepCount int    `json:"toolStepCount,omitempty"`
}

type deltaData struct {
	MessageID string `json:"messageId"`
	Text      string `json:"text"`
}

type toolData struct {
	Name    string `json:"name"`
	Status  string `json:"status"`
	Detail  string `json:"detail,omitempty"`
	Output  string `json:"output,omitempty"`
	Added   int    `json:"added,omitempty"`
	Removed int    `json:"removed,omitempty"`
}

type TaskSnapshot struct {
	Task              Record           `json:"task"`
	AssistantMessage  Message          `json:"assistantMessage"`
	FirstAvailableSeq int              `json:"firstAvailableSeq"`
	LastSeq           int              `json:"lastSeq"`
	PendingApproval   *ApprovalRequest `json:"pendingApproval,omitempty"`
}

func (s *Service) Send(input SendInput) (SendResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.sendLocked(input, nil, 0)
}

func (s *Service) sendLocked(input SendInput, team *TeamRun, stepIndex int) (SendResult, error) {
	return s.sendLockedWithOptions(input, team, stepIndex, false)
}

func (s *Service) sendLockedWithOptions(input SendInput, team *TeamRun, stepIndex int, delegated bool) (SendResult, error) {
	if s.runner == nil {
		return SendResult{}, fail("unsupported", "当前引擎未启用任务执行。")
	}
	if input.ClientMessageID == "" || len(input.ClientMessageID) > 128 || strings.TrimSpace(input.ClientMessageID) != input.ClientMessageID ||
		len(input.Text) > MaxTextBytes || len(input.Images) > MaxImages ||
		(strings.TrimSpace(input.Text) == "" && len(input.Images) == 0) {
		return SendResult{}, fail("invalid_params", "请提供有效的消息 ID，以及文字或图片。")
	}
	if input.Scenario == "" {
		input.Scenario = "reply"
	}
	if !ValidReasoningEffort(input.ReasoningEffort) {
		return SendResult{}, fail("invalid_params", "不支持的推理等级。")
	}
	if len(input.Images) == 0 {
		input.Images = nil
	}
	if err := validateComposerDraft(input.Draft); err != nil {
		return SendResult{}, err
	}
	// 以类型化输入算摘要，重复请求只复用一次任务，不额外保存图片正文副本。
	raw, err := json.Marshal(input)
	if err != nil {
		return SendResult{}, err
	}
	fingerprint := sha256.Sum256(raw)
	chat := s.chats[input.ChatID]
	if chat == nil {
		return SendResult{}, fail("not_found", "未找到指定聊天。")
	}
	if prior := chat.sent[input.ClientMessageID]; prior != nil {
		if prior.inputHash != fingerprint {
			return SendResult{}, fail("conflict", "该消息 ID 已用于另一条消息。")
		}
		return prior.sendResult(), nil
	}
	if chat.teamID != "" && (team == nil || chat.teamID != team.ID) {
		return SendResult{}, fail("busy", "该 Bot 正参与项目协作，可打开指挥台查看进度或停止协作。")
	}
	if chat.active != nil || s.active >= MaxActiveTasks {
		return SendResult{}, fail("busy", "当前任务正在运行，请稍后重试。")
	}
	retryTaskID := input.RetryTaskID
	if retryTaskID != "" {
		previous, err := s.retrySource(chat, input.RetryTaskID)
		if err != nil {
			return SendResult{}, err
		}
		if !sameRetryProject(previous.record.ProjectID, chat.chat.ProjectID) {
			return SendResult{}, fail("retry_workspace_changed", "继续前请切回原任务的工作区。")
		}
		retryTaskID = s.latestRetry(previous)
	}
	if s.db == nil && len(s.runs) >= MaxStoredTasks {
		return SendResult{}, fail("capacity_exceeded", "当前会话进程的任务数量已达上限。")
	}
	if err := s.runner.Validate(input.Scenario, chat.chat.ProjectID); err != nil {
		return SendResult{}, err
	}

	modelID := input.ModelID
	botName := chat.chat.Title
	if chat.chat.BotModelID != "" {
		if s.project(chat.chat.ProjectID) == nil {
			return SendResult{}, fail("not_found", "请为 Bot 重新选择项目。")
		}
		modelID = chat.chat.BotModelID
	}
	if modelID == "" {
		if active := s.activeModel(); active != nil {
			modelID = *active
		}
	}
	chosen := s.modelByID(modelID)
	if chosen == nil {
		return SendResult{}, fail("model_not_configured", "该模型已移除或尚未配置。")
	}
	if chosen.CLIEngineID != "" {
		if chat.chat.BotModelID == "" {
			return SendResult{}, fail("invalid_params", "请在项目指挥台创建本地 CLI Bot。")
		}
		if input.PlanOnly && !chosen.CLICanReview {
			return SendResult{}, fail("unsupported", "此 CLI 未提供可验证的只读模式。")
		}
		if input.RetryTaskID != "" {
			return SendResult{}, fail("unsupported", "本地 CLI 请发送新指令，按项目当前状态继续。")
		}
	}
	if len(input.Images) > 0 && !chosen.SupportsImage {
		return SendResult{}, fail("model_image_unsupported", "当前模型不支持图片。")
	}

	blobs, bytes, err := decodeImages(input.Images)
	if err != nil {
		return SendResult{}, err
	}
	if s.db == nil && s.imageBytes+bytes > MaxImageMemory {
		return SendResult{}, fail("capacity_exceeded", "当前会话进程的图片容量已达上限。")
	}
	now := time.Now().UTC()
	taskID := s.id("task")
	user := &Message{ID: s.id("msg"), Role: "user", Text: input.Text, TaskID: taskID, CreatedAt: now, Images: []Image{}}
	assistant := &Message{ID: s.id("msg"), Role: "assistant", TaskID: taskID, CreatedAt: now, Images: []Image{}}
	var changes []change
	for _, blob := range blobs {
		blob.image.ID = s.id("img")
		blob.chatID = input.ChatID
		if s.db != nil {
			changes = append(changes, change{"image", blob.image.ID, blob.bytes})
			blob.bytes = nil
		}
		s.images[blob.image.ID] = blob
		user.Images = append(user.Images, blob.image)
	}
	if s.db == nil {
		s.imageBytes += bytes
	}
	if len(chat.messages) == 0 && chat.chat.BotModelID == "" {
		chat.chat.Title = title(input.Text)
	}
	chat.chat.UpdatedAt = now
	chat.messages = append(chat.messages, user, assistant)

	ctx, cancel := context.WithCancel(s.ctx)
	run := &runState{
		record: Record{ID: taskID, ChatID: input.ChatID, ProjectID: chat.chat.ProjectID, UserMessageID: user.ID,
			AssistantMessageID: assistant.ID, ModelID: modelID, Status: "queued", CreatedAt: now},
		chat: chat, user: user, assistant: assistant, inputHash: fingerprint, cancel: cancel, result: emptyResult(taskID),
		clientMessageID: input.ClientMessageID,
		draft:           input.Draft, retryTaskID: retryTaskID, planOnly: input.PlanOnly,
		scenario: input.Scenario, effectsTracked: s.db != nil, delegated: delegated,
	}
	if team != nil {
		run.record.TeamID = team.ID
		run.record.TeamRole = team.Steps[stepIndex].Role
		team.Steps[stepIndex].TaskID = taskID
		team.UpdatedAt = now
		changes = append(changes, change{"team", team.ID, *team})
	}
	s.runs[taskID] = run
	chat.sent[input.ClientMessageID] = run
	chat.active = run
	s.active++
	changes = append(changes, change{"chat", chat.chat.ID, chat.chat},
		change{"message", user.ID, *user}, change{"message", assistant.ID, *assistant})
	if err := s.appendEvent(run, "task.status", statusData{Status: "queued"}, changes...); err != nil {
		cancel()
		return SendResult{}, err
	}
	s.workers.Add(1)
	go func() {
		defer s.workers.Done()
		s.execute(ctx, run, input.Scenario, input.ReasoningEffort, input.PlanOnly, input.RequireApproval, botName)
	}()
	return run.sendResult(), nil
}

func decodeImages(inputs []ImageInput) ([]storedImage, int, error) {
	blobs := make([]storedImage, 0, len(inputs))
	total := 0
	for _, input := range inputs {
		switch input.MediaType {
		case "image/png", "image/jpeg", "image/webp", "image/gif":
		default:
			return nil, 0, fail("invalid_image", "仅支持 PNG、JPEG、WebP 和 GIF 图片。")
		}
		if len(input.DataBase64) > base64.StdEncoding.EncodedLen(MaxImageBytes) {
			return nil, 0, fail("image_too_large", "单张图片最多 3 MiB。")
		}
		bytes, err := base64.StdEncoding.Strict().DecodeString(input.DataBase64)
		if err != nil || len(bytes) == 0 || http.DetectContentType(bytes) != input.MediaType {
			return nil, 0, fail("invalid_image", "图片内容与媒体类型不符或编码无效。")
		}
		if len(bytes) > MaxImageBytes {
			return nil, 0, fail("image_too_large", "单张图片最多 3 MiB。")
		}
		blobs = append(blobs, storedImage{image: Image{MediaType: input.MediaType, SizeBytes: len(bytes)}, bytes: bytes})
		total += len(bytes)
	}
	return blobs, total, nil
}

func title(text string) string {
	text = strings.TrimSpace(text)
	if text == "" {
		return "图片聊天"
	}
	if index := strings.IndexAny(text, "\n\r"); index >= 0 {
		text = text[:index]
	}
	runes := []rune(text)
	return string(runes[:min(40, len(runes))])
}

func emptyResult(id string) Result {
	return Result{TaskID: id, Files: []FileResult{}, Sources: []Source{}, Undo: "unavailable"}
}

func (r *runState) sendResult() SendResult {
	return SendResult{Task: r.record, UserMessage: *r.user, AssistantMessage: *r.assistant, LastSeq: r.lastSeq}
}

func (s *Service) execute(ctx context.Context, run *runState, scenario, reasoningEffort string, planOnly, requireApproval bool, botName string) {
	s.mu.Lock()
	if run.chat.active != run {
		s.mu.Unlock()
		return
	}
	run.record.Status = "running"
	if err := s.appendEvent(run, "task.status", statusData{Status: "running"}); err != nil {
		run.cancel()
		s.mu.Unlock()
		return
	}
	input := RunInput{
		ID: run.record.ID, Scenario: scenario, ModelID: run.record.ModelID,
		ReasoningEffort: reasoningEffort, PlanOnly: planOnly, RequireApproval: requireApproval,
		Project: s.project(run.record.ProjectID),
		Steering: func(final bool) []string {
			s.mu.Lock()
			defer s.mu.Unlock()
			incoming := run.steering
			run.steering = nil
			run.closing = final && len(incoming) == 0
			return incoming
		},
		Ask: func(ctx context.Context, req ApprovalRequest) (string, error) { return s.awaitChoice(ctx, run, req) },
		Title: func(name string) {
			s.mu.Lock()
			defer s.mu.Unlock()
			if run.chat.active == run && run.chat.chat.Title == title(run.user.Text) {
				run.chat.chat.Title = name
				s.appendEvent(run, "chat.title", map[string]string{"title": name}, change{"chat", run.chat.chat.ID, run.chat.chat})
			}
		},
		Approve: func(reqCtx context.Context, req ApprovalRequest) (bool, error) {
			return s.requestApproval(reqCtx, run, req)
		},
	}
	if run.chat.chat.BotModelID != "" {
		input.BotName = botName
		input.Title = nil
	}
	input.TeamRole = run.record.TeamRole
	// 协作隔离 Worktree 启用时，实现与复核 Bot 均在隔离 worktree 目录内运行，不直接修改主工作区。
	if run.record.TeamID != "" && (input.TeamRole == teamImplementer || input.TeamRole == teamReviewer) {
		if team := s.teams[run.record.TeamID]; team != nil && team.WorktreePath != "" {
			wtProj := &Project{
				ID:   team.ProjectID,
				Name: "Worktree · " + team.WorktreeBranch,
				Path: team.WorktreePath,
			}
			if runner, ok := s.runner.(WorkspaceRunner); ok {
				if canonical, key, resErr := runner.ResolveProject(team.WorktreePath); resErr == nil {
					wtProj.Path = canonical
					wtProj.DirectoryKey = key
				}
			}
			input.Project = wtProj
		}
	}
	// 调查、复核和独立评议不弹选择卡片；侧边提问也不显示选择卡片。
	if run.chat.chat.Hidden || input.TeamRole == teamInvestigator || input.TeamRole == teamReviewer || input.TeamRole == teamDeliberator {
		input.Ask = nil
	}
	// 普通项目会话（非委派子任务、非流水线内部步骤）可动态委派同项目下的其他 Bot。
	if !run.delegated && run.record.TeamID == "" && run.record.ProjectID != nil && !run.chat.chat.Hidden {
		projID := *run.record.ProjectID
		callerChatID := run.chat.chat.ID
		if bots := s.projectBotsLocked(projID, callerChatID); len(bots) > 0 {
			input.ProjectBots = bots
			input.DelegateBot = func(dCtx context.Context, botRef, goal string, readOnly bool) (DelegateResult, error) {
				return s.delegateToBot(dCtx, projID, callerChatID, requireApproval, botRef, goal, readOnly)
			}
		}
	}
	input.Recovery = s.retryHistory(run)
	if run.record.ProjectID == nil && s.db != nil {
		input.WorkspacePath = s.localWorkspace(run.chat.chat)
	}
	var err error
	if s.db != nil {
		input.Turns, err = s.contextTurns(run)
	}
	s.mu.Unlock()

	if err == nil {
		err = s.runner.Run(ctx, input, func(update Update) {
			s.mu.Lock()
			defer s.mu.Unlock()
			if run.chat.active == run && ctx.Err() == nil && s.storageFailure == nil {
				s.applyUpdate(run, update)
				if s.storageFailure != nil {
					run.cancel()
				}
			}
		})
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if run.chat.active != run {
		return
	}
	switch {
	case ctx.Err() != nil:
		s.finish(run, "cancelled", nil)
	case err != nil:
		s.finish(run, "failed", ProtocolError(err))
	default:
		s.finish(run, "completed", nil)
	}
}

func (s *Service) applyUpdate(run *runState, update Update) {
	switch {
	case update.Text != "":
		run.assistant.Text += update.Text
		s.appendEvent(run, "message.delta", deltaData{MessageID: run.assistant.ID, Text: update.Text})
	case update.ToolName != "":
		s.appendEvent(run, "tool.status", toolData{
			Name: update.ToolName, Status: update.ToolStatus, Detail: update.ToolDetail,
			Output: update.ToolOutput, Added: update.ToolAdded, Removed: update.ToolRemoved,
		})
	case update.Source != nil:
		run.result.Sources = append(run.result.Sources, *update.Source)
		s.appendEvent(run, "search.source", *update.Source)
	case update.File != nil:
		found := false
		for i, file := range run.result.Files {
			if file.Path == update.File.Path {
				run.result.Files[i] = *update.File
				found = true
				break
			}
		}
		if !found {
			run.result.Files = append(run.result.Files, *update.File)
		}
		s.appendEvent(run, "file.preview", *update.File)
	case update.Usage != nil:
		run.result.Usage = update.Usage
		if update.ContextStep != nil {
			step := *update.ContextStep
			step.TaskID = run.record.ID
			const maxContextSteps = 240
			if len(run.result.ContextSteps) >= maxContextSteps {
				run.result.ContextSteps = append(run.result.ContextSteps[:0], run.result.ContextSteps[len(run.result.ContextSteps)-maxContextSteps+1:]...)
			}
			run.result.ContextSteps = append(run.result.ContextSteps, step)
		}
		s.appendEvent(run, "task.usage", *update.Usage)
	case update.Command != nil:
		if len(run.result.Commands) == 16 {
			run.result.Commands = append(run.result.Commands[:0], run.result.Commands[1:]...)
		}
		run.result.Commands = append(run.result.Commands, *update.Command)
		s.appendEvent(run, "command.result", *update.Command)
	case update.Activity != nil:
		s.appendEvent(run, "task.activity", *update.Activity)
	}
}

func (s *Service) appendEvent(run *runState, kind string, data any, extra ...change) error {
	if len(run.events) == MaxEvents {
		run.events = append(run.events[:0], run.events[1:]...)
	}
	run.lastSeq++
	event := Event{
		TaskID: run.record.ID, Seq: run.lastSeq, At: time.Now().UTC(), Type: kind, Data: data,
	}
	run.events = append(run.events, event)
	if kind == "tool.status" {
		run.trackToolStep(event)
	}
	err := s.persistEvent(run, event, extra)
	// 唤醒可合并，事件以各任务的序号回放，不依赖通知次数。
	select {
	case s.changed <- struct{}{}:
	default:
	}
	return err
}

func (s *Service) finish(run *runState, status string, problem *Error) {
	run.cancel()
	run.chat.active = nil
	s.active--
	run.record.Status = status
	run.record.Error = problem
	now := time.Now().UTC()
	run.chat.chat.UpdatedAt = now
	duration := max(0, now.Sub(run.record.CreatedAt).Milliseconds())
	run.assistant.DurationMS = &duration
	if status == "completed" && len(run.result.Files) > 0 {
		run.result.Undo = "available"
	}
	if runner, ok := s.runner.(WorkspaceRunner); ok {
		if state, err := runner.CanUndo(run.record.ID); err == nil {
			run.result.Undo = state
		}
	}
	run.settleToolSteps(status)
	s.appendEvent(run, "task.finished", statusData{Status: status, Error: problem,
		DurationMS: run.assistant.DurationMS, ToolStepCount: run.assistant.ToolStepCount})
	if run.record.TeamID != "" {
		s.advanceTeam(s.teams[run.record.TeamID])
	}
}

func (s *Service) Cancel(id string) (Record, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run := s.runs[id]
	if run == nil {
		return Record{}, fail("not_found", "未找到指定任务。")
	}
	if run.chat.active == run {
		if s.db != nil {
			run.cancel()
		} else {
			s.finish(run, "cancelled", nil)
		}
	}
	return run.record, nil
}

func (s *Service) requestApproval(ctx context.Context, run *runState, req ApprovalRequest) (bool, error) {
	s.mu.Lock()
	if run.chat.approvedCategories["*"] || (req.Category != "" && run.chat.approvedCategories[req.Category]) {
		s.mu.Unlock()
		return true, nil
	}
	s.mu.Unlock()
	decision, err := s.awaitChoice(ctx, run, req)
	return decision == "allow_once" || decision == "allow_category" || decision == "allow_all", err
}
func (s *Service) awaitChoice(ctx context.Context, run *runState, req ApprovalRequest) (string, error) {
	s.mu.Lock()
	req.ID = s.id("appr")
	pa := &pendingApproval{req: req, ch: make(chan string, 1)}
	run.pendingApproval = pa
	_ = s.appendEvent(run, "approval.required", req)
	s.mu.Unlock()

	var decision string
	var retErr error
	select {
	case decision = <-pa.ch:
	case <-ctx.Done():
		decision = "cancelled"
		retErr = ctx.Err()
	}

	s.mu.Lock()
	if run.pendingApproval == pa {
		run.pendingApproval = nil
	}
	if req.Tool == "ask_user" && retErr == nil {
		run.result.Decisions = append(run.result.Decisions, req.Target+" — "+decision)
	}
	_ = s.appendEvent(run, "approval.resolved", approvalResolvedData{ApprovalID: req.ID, Decision: decision})
	s.mu.Unlock()

	return decision, retErr
}

func (s *Service) Approve(taskID, approvalID, decision string) (map[string]any, error) {
	switch decision {
	case "allow_once", "allow_category", "allow_all", "deny":
	default:
		return nil, fail("invalid_params", "审批决定必须是 allow_once、allow_category、allow_all 或 deny。")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	run := s.runs[taskID]
	if run == nil {
		return nil, fail("not_found", "未找到指定任务。")
	}
	pa := run.pendingApproval
	if pa == nil || pa.req.Tool == "ask_user" || (approvalID != "" && pa.req.ID != approvalID) {
		return nil, fail("not_found", "当前没有匹配的待审批请求。")
	}
	if decision == "allow_category" && pa.req.Category != "" {
		if run.chat.approvedCategories == nil {
			run.chat.approvedCategories = make(map[string]bool)
		}
		run.chat.approvedCategories[pa.req.Category] = true
	} else if decision == "allow_all" {
		if run.chat.approvedCategories == nil {
			run.chat.approvedCategories = make(map[string]bool)
		}
		run.chat.approvedCategories["*"] = true
	}
	reqID := pa.req.ID
	run.pendingApproval = nil
	select {
	case pa.ch <- decision:
	default:
	}
	return map[string]any{"approvalId": reqID, "decision": decision, "approved": decision != "deny"}, nil
}

func (s *Service) Snapshot(id string) (TaskSnapshot, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run := s.runs[id]
	if run == nil {
		return TaskSnapshot{}, fail("not_found", "未找到指定任务。")
	}
	var pending *ApprovalRequest
	if run.pendingApproval != nil {
		copyReq := run.pendingApproval.req
		pending = &copyReq
	}
	return TaskSnapshot{Task: run.record, AssistantMessage: *run.assistant,
		LastSeq: run.lastSeq, FirstAvailableSeq: run.firstSeq(), PendingApproval: pending}, nil
}

func (r *runState) firstSeq() int { return r.lastSeq - len(r.events) + 1 }

func (s *Service) Events(id string, after, limit int) (EventPage, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run := s.runs[id]
	if run == nil {
		return EventPage{}, fail("not_found", "未找到指定任务。")
	}
	size, err := pageSize(limit)
	if err != nil {
		return EventPage{}, err
	}
	first := run.firstSeq()
	if after < 0 || after > run.lastSeq {
		return EventPage{}, fail("invalid_cursor", "事件游标无效。")
	}
	if after < first-1 {
		return EventPage{}, &Error{Code: "event_gap", Message: "事件已裁剪，请先读取任务快照。",
			Details: map[string]int{"firstAvailableSeq": first, "lastSeq": run.lastSeq}}
	}
	start := after - first + 1
	end := min(start+size, len(run.events))
	next := after + (end - start)
	return EventPage{
		Events: append([]Event{}, run.events[start:end]...), NextSeq: next,
		FirstAvailableSeq: first, LastSeq: run.lastSeq, HasMore: next < run.lastSeq,
	}, nil
}

func (s *Service) Result(id string) (Result, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run := s.runs[id]
	if run == nil {
		return Result{}, fail("not_found", "未找到指定任务。")
	}
	result := run.result
	if runner, ok := s.runner.(WorkspaceRunner); ok && run.chat.active != run {
		state, err := runner.CanUndo(id)
		if err != nil {
			return Result{}, err
		}
		result.Undo = state
	}
	result.Files = append([]FileResult{}, result.Files...)
	result.Sources = append([]Source{}, result.Sources...)
	result.Commands = slices.Clone(result.Commands)
	result.ToolSteps = slices.Clone(result.ToolSteps)
	result.ContextSteps = slices.Clone(result.ContextSteps)
	return result, nil
}

func (s *Service) Undo(id string) (Result, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.undoLocked(id)
}
func (s *Service) undoLocked(id string) (Result, error) {
	run := s.runs[id]
	if run == nil {
		return Result{}, fail("not_found", "未找到指定任务。")
	}
	if run.chat.active == run {
		return Result{}, fail("busy", "任务进行中，请结束后再撤销。")
	}
	if runner, ok := s.runner.(WorkspaceRunner); ok {
		project := s.project(run.record.ProjectID)
		if project == nil && run.record.ProjectID == nil && s.db != nil {
			state, err := runner.CanUndo(id)
			if err != nil {
				return Result{}, err
			}
			if state != "unavailable" {
				path, key, err := runner.ResolveProject(s.localWorkspace(run.chat.chat))
				if err != nil {
					return Result{}, fail("undo_conflict", "找不到此聊天的本地工作区。")
				}
				project = &Project{Path: path, DirectoryKey: key}
			}
		}
		if project == nil {
			return Result{}, fail("undo_unavailable", "当前任务没有工作区改动。")
		}
		if err := runner.Undo(id, *project); err != nil {
			return Result{}, err
		}
		if run.result.Undo != "undone" {
			run.result.Undo = "available"
		}
	}
	switch run.result.Undo {
	case "available":
		run.result.Undo = "undone"
		if err := s.appendEvent(run, "task.undo", struct {
			Status string `json:"status"`
		}{Status: "undone"}); err != nil {
			return Result{}, err
		}
	case "undone":
	default:
		return Result{}, fail("undo_unavailable", "当前任务没有可撤销的模拟改动。")
	}
	result := run.result
	result.Files = append([]FileResult{}, result.Files...)
	result.Sources = append([]Source{}, result.Sources...)
	result.Commands = slices.Clone(result.Commands)
	result.ToolSteps = slices.Clone(result.ToolSteps)
	result.ContextSteps = slices.Clone(result.ContextSteps)
	return result, nil
}

func (s *Service) newWorkspaceDir(now time.Time, chatID string) string {
	if configured, ok := s.runner.(interface{ WorkspaceRoot() string }); ok {
		if root := configured.WorkspaceRoot(); root != "" {
			return filepath.Join(root, now.UTC().Format(time.DateOnly), chatID)
		}
	}
	return ""
}

func (s *Service) localWorkspace(chat Chat) string {
	if chat.WorkspaceDir != "" {
		return chat.WorkspaceDir
	}
	return filepath.Join(s.db.ProfileDir(), "workspaces", chat.CreatedAt.UTC().Format(time.DateOnly), chat.ID)
}
