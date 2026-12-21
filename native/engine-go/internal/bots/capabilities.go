// Bot 完整能力扩展：记忆注入与自动沉淀、运行时限额、Bot 间 handoff、审批代答与升级以及 SSH 工具接入。
package bots

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/routines"
	"xingzhou-agent/native/engine-go/internal/ssh"
	"xingzhou-agent/native/engine-go/internal/task"
)

const (
	MaxInjectedMemories = 20
	MaxInjectedMemRunes = 4000
	MaxAutoSummaryRunes = 300
	MaxHandoffHops      = 3
)

var (
	ErrLimitExceeded  = errors.New("已达到 Bot 运行限额")
	ErrHandoffDenied  = errors.New("无法执行 Bot 交接")
	ErrApprovalNeeded = errors.New("需要人工审批")
	// ErrApprovalBlocked 表示当前权限级别直接拦截了该操作（如只读模式下写入/执行命令），没有可审批的余地。
	ErrApprovalBlocked = errors.New("已被当前权限拦截")
	// ErrApprovalNotFound 表示审批请求不存在或已处理。
	ErrApprovalNotFound = errors.New("未找到待处理的审批请求")
)

// SetSSHStore 注入 SSH 存储，使拥有 SSH 授权的 Bot 可在对话与工作会话中调用 SSH 工具。
func (s *ChatService) SetSSHStore(st *ssh.Store) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sshStore = st
}

// BuildRoleWithMemory 将 Bot 的持久记忆（优先匹配当前项目，其次全局，最多 20 条 / 4000 字符）注入 ROLE.md 末尾。
func (s *ChatService) BuildRoleWithMemory(bot Bot, projectPath string) string {
	base := strings.TrimSpace(bot.RoleMD)
	if s == nil || s.store == nil {
		return base
	}
	all, err := s.store.ListMemory(bot.ID)
	if err != nil || len(all) == 0 {
		return base
	}
	canonProj := ""
	if strings.TrimSpace(projectPath) != "" {
		if c, cErr := resolveRealPath(projectPath); cErr == nil {
			canonProj = c
		} else {
			canonProj = strings.TrimSpace(projectPath)
		}
	}

	var projMems, globalMems []BotMemory
	for _, m := range all {
		if strings.TrimSpace(m.Text) == "" {
			continue
		}
		if m.Scope == "project" {
			if canonProj != "" && m.ProjectPath != nil {
				mp := strings.TrimSpace(*m.ProjectPath)
				if c, cErr := resolveRealPath(mp); cErr == nil {
					mp = c
				}
				if mp == canonProj {
					projMems = append(projMems, m)
				}
			}
			continue
		}
		globalMems = append(globalMems, m)
	}

	ordered := append(projMems, globalMems...)
	if len(ordered) == 0 {
		return base
	}

	var lines []string
	totalRunes := 0
	for _, m := range ordered {
		if len(lines) >= MaxInjectedMemories {
			break
		}
		prefix := "[全局]"
		if m.Scope == "project" {
			prefix = "[项目]"
		}
		line := fmt.Sprintf("- %s(%s) %s", prefix, m.Kind, strings.TrimSpace(m.Text))
		rLen := utf8.RuneCountInString(line) + 1
		if totalRunes+rLen > MaxInjectedMemRunes {
			break
		}
		lines = append(lines, line)
		totalRunes += rLen
	}
	if len(lines) == 0 {
		return base
	}
	memBlock := "## Bot 记忆\n" + strings.Join(lines, "\n")
	if base == "" {
		return memBlock
	}
	return base + "\n\n" + memBlock
}

// RecordAutoWorkMemory 在 bot_work 正常完成后自动沉淀一条 <=300 字符的 work_summary 记忆（去重）。
func (s *ChatService) RecordAutoWorkMemory(bot Bot, work BotWork) {
	if s == nil || s.store == nil || work.Status != "done" {
		return
	}
	summary := strings.TrimSpace(work.Summary)
	if summary == "" || summary == "工作会话已完成（无文本输出）。" {
		return
	}
	text := summary
	if strings.TrimSpace(work.Title) != "" {
		text = fmt.Sprintf("[%s] %s", strings.TrimSpace(work.Title), summary)
	}
	text = strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(text) > MaxAutoSummaryRunes {
		r := []rune(text)
		text = string(r[:MaxAutoSummaryRunes-1]) + "…"
	}
	// 按规范化文本去重
	existing, err := s.store.ListMemory(bot.ID)
	if err == nil {
		norm := strings.ToLower(strings.TrimSpace(text))
		for _, m := range existing {
			if strings.ToLower(strings.TrimSpace(m.Text)) == norm {
				return
			}
		}
	}
	scope := "global"
	var projPath *string
	if work.ProjectPath != nil && strings.TrimSpace(*work.ProjectPath) != "" {
		scope = "project"
		p := strings.TrimSpace(*work.ProjectPath)
		projPath = &p
	}
	_, _ = s.store.AddMemory(bot.ID, scope, projPath, "work_summary", text, "auto")
}

// CheckWorkLimits 在启动新工作会话前检查 maxConcurrent 与 maxDaily 限额。
func (s *ChatService) CheckWorkLimits(bot Bot) error {
	if s == nil || s.db == nil {
		return nil
	}
	if bot.Limits.MaxConcurrent != nil && *bot.Limits.MaxConcurrent > 0 {
		var running int
		err := s.db.WithSQL(func(conn *sql.DB) error {
			return conn.QueryRow(`SELECT COUNT(1) FROM bot_work WHERE bot_id=? AND status IN ('queued','running')`, bot.ID).Scan(&running)
		})
		if err == nil && running >= *bot.Limits.MaxConcurrent {
			return fmt.Errorf("%w：同时运行的工作会话数已达上限（%d）", ErrLimitExceeded, *bot.Limits.MaxConcurrent)
		}
	}
	if bot.Limits.MaxDaily != nil && *bot.Limits.MaxDaily > 0 {
		todayStart := time.Now().UTC().Format("2006-01-02") + "T00:00:00Z"
		var todayCount int
		err := s.db.WithSQL(func(conn *sql.DB) error {
			return conn.QueryRow(`SELECT COUNT(1) FROM bot_work WHERE bot_id=? AND created_at >= ?`, bot.ID, todayStart).Scan(&todayCount)
		})
		if err == nil && todayCount >= *bot.Limits.MaxDaily {
			return fmt.Errorf("%w：今日工作会话数已达上限（%d）", ErrLimitExceeded, *bot.Limits.MaxDaily)
		}
	}
	return nil
}

// WorkTimeout 返回 Bot 配置的单次工作会话超时时长（未配置返回 0）。
func WorkTimeout(bot Bot) time.Duration {
	if bot.Limits.TimeLimitMinutes != nil && *bot.Limits.TimeLimitMinutes > 0 {
		return time.Duration(*bot.Limits.TimeLimitMinutes) * time.Minute
	}
	return 0
}

// CountConsecutiveRoutineRounds 统计指定会话末尾连续由 routine 触发的无人值守轮次数。
func (s *ChatService) CountConsecutiveRoutineRounds(sessionID string) int {
	entries, err := s.ListEntries(sessionID, 0)
	if err != nil {
		return 0
	}
	count := 0
	for i := len(entries) - 1; i >= 0; i-- {
		if entries[i].Kind != "user" {
			continue
		}
		origin, _ := entries[i].Payload["origin"].(string)
		if origin == "routine" {
			count++
		} else {
			break
		}
	}
	return count
}

// RoutineRunOptions 描述定时任务触发时对 Bot 默认运行的覆盖与权限收窄。
type RoutineRunOptions struct {
	AgentID            string
	ModelID            string
	Effort             string
	ProjectPath        string
	ProjectNone        bool
	UnattendedBrowser  bool
	PlanOnly           bool
	DenyCommands       bool
	DisableSubSessions bool
	NetworkDisabled    bool
	ExtraReadDirs      []string
	TimeLimit          time.Duration
}

// RoutineRunOptionsFromTarget 把定时任务 target_json 转换为 Bot 运行覆盖参数（项目、模型、权限收窄、超时等）。
func RoutineRunOptionsFromTarget(target map[string]any) RoutineRunOptions {
	opts := routines.ParseOptions(target)
	out := RoutineRunOptions{
		AgentID:            opts.AgentID,
		ModelID:            opts.ModelID,
		Effort:             opts.Effort,
		ProjectPath:        opts.ProjectPath,
		ProjectNone:        opts.ProjectNone,
		UnattendedBrowser:  opts.UnattendedBrowser,
		PlanOnly:           opts.Permission == "read",
		DenyCommands:       opts.Permission == "workspace",
		DisableSubSessions: !opts.AllowSubSessions,
		NetworkDisabled:    !opts.Network,
		ExtraReadDirs:      opts.ExtraReadDirs,
	}
	if opts.TimeLimitMinutes > 0 {
		out.TimeLimit = time.Duration(opts.TimeLimitMinutes) * time.Minute
	}
	return out
}

// unattendedBrowserAllowed 判断浏览器操控审批是否可在定时任务无人值守时自动放行：
// 仅放行页面读取与打开/点击/输入等常规操作，脚本 eval 始终需要人工确认。
func unattendedBrowserAllowed(req task.ApprovalRequest) bool {
	category := strings.ToLower(strings.TrimSpace(req.Category))
	if category == "browser_read" {
		return true
	}
	if category != "browser_control" {
		return false
	}
	first, _, _ := strings.Cut(strings.ToLower(strings.TrimSpace(req.Target)), " ")
	return first != "eval"
}

// SendRoutine 由例行调度器触发，执行前检查 maxUnattendedRounds 限额并标记 origin="routine"。
func (s *ChatService) SendRoutine(botID, prompt string) (ChatSendResult, error) {
	return s.SendRoutineWithOptions(botID, prompt, RoutineRunOptions{})
}

// SendRoutineWithOptions 按定时任务配置覆盖本次运行的智能体/模型/项目与权限收窄，并可选限制运行时长。
func (s *ChatService) SendRoutineWithOptions(botID, prompt string, opts RoutineRunOptions) (ChatSendResult, error) {
	prompt = strings.TrimSpace(prompt)
	if prompt == "" {
		return ChatSendResult{}, ErrEmptyPrompt
	}
	bot, chat, err := s.resolveChat(botID, "")
	if err != nil {
		return ChatSendResult{}, err
	}
	if bot.Paused {
		return ChatSendResult{}, ErrBotPaused
	}
	if bot.Limits.MaxUnattendedRounds != nil && *bot.Limits.MaxUnattendedRounds > 0 {
		rounds := s.CountConsecutiveRoutineRounds(chat.SessionID)
		if rounds >= *bot.Limits.MaxUnattendedRounds {
			return ChatSendResult{}, fmt.Errorf("%w：例行无人值守轮次已达上限（%d），请人工介入后再继续", ErrLimitExceeded, *bot.Limits.MaxUnattendedRounds)
		}
	}
	return s.sendWithOrigin(bot, chat, prompt, "routine", opts)
}

func (s *ChatService) sendWithOrigin(bot Bot, chat BotChat, text, origin string, opts RoutineRunOptions) (ChatSendResult, error) {
	if s.runner == nil {
		return ChatSendResult{}, errors.New("当前引擎未启用模型执行")
	}
	s.mu.Lock()
	if s.active[chat.ID] != nil {
		s.mu.Unlock()
		return ChatSendResult{}, ErrChatBusy
	}
	var runCtx context.Context
	var cancel context.CancelFunc
	if opts.TimeLimit > 0 {
		runCtx, cancel = context.WithTimeout(s.ctx, opts.TimeLimit)
	} else {
		runCtx, cancel = context.WithCancel(s.ctx)
	}
	s.active[chat.ID] = &activeChatRun{cancel: cancel, opts: opts}
	s.mu.Unlock()

	payload := map[string]any{"text": text}
	if origin != "" {
		payload["origin"] = origin
	}
	userEntry, err := s.AppendEntry(chat.SessionID, "user", payload)
	if err != nil {
		cancel()
		s.mu.Lock()
		delete(s.active, chat.ID)
		s.mu.Unlock()
		return ChatSendResult{}, err
	}
	s.touchChat(chat.ID)
	s.updateSessionStatus(chat.SessionID, "running")

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.executeChat(runCtx, bot, chat)
	}()

	return ChatSendResult{
		BotID:     bot.ID,
		ChatID:    chat.ID,
		SessionID: chat.SessionID,
		UserEntry: userEntry,
		Status:    "running",
	}, nil
}

// FindBotByRef 按 ID 或 @handle 查找 Bot。
func (s *ChatService) FindBotByRef(ref string) (Bot, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return Bot{}, ErrNotFound
	}
	if b, err := s.store.Get(ref); err == nil {
		return b, nil
	}
	handle := strings.ToLower(strings.TrimPrefix(ref, "@"))
	all, err := s.store.List()
	if err != nil {
		return Bot{}, err
	}
	for _, b := range all {
		if strings.ToLower(b.Handle) == handle || b.ID == ref {
			return b, nil
		}
	}
	return Bot{}, ErrNotFound
}

// HandoffToBot 执行 Bot 间交接：校验目标状态/协作开关/权限/3跳上限/防循环，在目标默认对话执行并回写摘要。
func (s *ChatService) HandoffToBot(
	ctx context.Context,
	fromBot Bot,
	fromChatID string,
	chain []string,
	req task.HandoffRequest,
) (task.HandoffResult, error) {
	if s == nil || s.store == nil || s.runner == nil {
		return task.HandoffResult{}, errors.New("Bot 服务尚未就绪")
	}
	req.Target = strings.TrimSpace(req.Target)
	req.Prompt = strings.TrimSpace(req.Prompt)
	if req.Target == "" || req.Prompt == "" {
		return task.HandoffResult{}, fmt.Errorf("%w：target 与 prompt 均不能为空", ErrHandoffDenied)
	}

	targetBot, err := s.FindBotByRef(req.Target)
	if err != nil {
		return task.HandoffResult{}, fmt.Errorf("%w：未找到目标 Bot %q", ErrHandoffDenied, req.Target)
	}
	if targetBot.Paused {
		return task.HandoffResult{}, fmt.Errorf("%w：目标 Bot「%s」已暂停", ErrHandoffDenied, targetBot.Name)
	}
	if !targetBot.Collab.AcceptHandoffs {
		return task.HandoffResult{}, fmt.Errorf("%w：目标 Bot「%s」未开启接收交接（acceptHandoffs=false）", ErrHandoffDenied, targetBot.Name)
	}
	if strings.TrimSpace(req.ProjectPath) != "" {
		if _, _, gErr := CheckWorkGrant(fromBot, req.ProjectPath); gErr != nil {
			return task.HandoffResult{}, fmt.Errorf("%w：来源 Bot 对路径 %s 缺少写/命令权限", ErrHandoffDenied, req.ProjectPath)
		}
	}

	// 构建并校验交接链（防循环 + 最多 3 跳）
	curChain := append([]string(nil), chain...)
	if len(curChain) == 0 {
		curChain = []string{fromBot.ID}
	}
	for _, id := range curChain {
		if id == targetBot.ID {
			return task.HandoffResult{}, fmt.Errorf("%w：检测到 Bot 交接循环（%s 已在交接链中）", ErrHandoffDenied, targetBot.Handle)
		}
	}
	if len(curChain) >= MaxHandoffHops {
		return task.HandoffResult{}, fmt.Errorf("%w：交接链路已达最大跳数（%d 跳）", ErrHandoffDenied, MaxHandoffHops)
	}
	nextChain := append(curChain, targetBot.ID)

	_, targetChat, err := s.resolveChat(targetBot.ID, "")
	if err != nil {
		return task.HandoffResult{}, err
	}

	// 占用目标对话运行锁：避免与用户正在进行的对话或并发交接交错写入同一线程。
	s.mu.Lock()
	if _, busy := s.active[targetChat.ID]; busy {
		s.mu.Unlock()
		return task.HandoffResult{}, fmt.Errorf("%w：目标 Bot「%s」的当前对话正在运行，请稍后再交接", ErrHandoffDenied, targetBot.Name)
	}
	runCtx, cancelRun := context.WithCancel(ctx)
	s.active[targetChat.ID] = &activeChatRun{cancel: cancelRun}
	s.mu.Unlock()
	defer func() {
		cancelRun()
		s.mu.Lock()
		delete(s.active, targetChat.ID)
		s.mu.Unlock()
		s.updateSessionStatus(targetChat.SessionID, "idle")
	}()
	s.updateSessionStatus(targetChat.SessionID, "running")

	handoffText := fmt.Sprintf("[来自 @%s 的交接任务]\n%s", fromBot.Handle, req.Prompt)
	if strings.TrimSpace(req.ProjectPath) != "" {
		handoffText += "\n项目路径：" + strings.TrimSpace(req.ProjectPath)
	}
	_, _ = s.AppendEntry(targetChat.SessionID, "user", map[string]any{
		"text":         handoffText,
		"origin":       "handoff",
		"fromBotId":    fromBot.ID,
		"fromHandle":   fromBot.Handle,
		"handoffChain": nextChain,
	})

	wsPath := filepath.Join(s.db.ProfileDir(), "bot-workspaces", targetBot.ID, targetChat.ID)
	// 交接目标同样以 Bot 当前默认对话权限为准，避免旧对话快照导致误判为只读。
	planOnly := targetBot.ChatLevel == "read"
	approver := s.BuildApprover(targetBot, targetChat.SessionID, targetChat.ID, req.ProjectPath, planOnly)
	input := task.RunInput{
		ID:              newID("bho"),
		BotID:           targetBot.ID,
		BotChatID:       targetChat.ID,
		BotName:         targetBot.Name,
		AgentID:         targetBot.AgentID,
		SessionID:       targetChat.SessionID,
		RoleMD:          s.BuildRoleWithMemory(targetBot, req.ProjectPath),
		Scenario:        "reply",
		ModelID:         s.pickModel(targetBot),
		ReasoningEffort: targetBot.Effort,
		PlanOnly:        planOnly,
		RequireApproval: true,
		WorkspacePath:   wsPath,
		Turns:           []task.Turn{{Role: "user", Text: handoffText}},
		Approve:         approver,
		SSHTool:         s.BuildSSHTool(targetBot, targetChat.SessionID, approver, planOnly),
		OnStartWork: func(wCtx context.Context, wReq task.StartWorkRequest) (task.StartWorkResult, error) {
			return s.StartWork(wCtx, targetBot.ID, targetChat.ID, wReq, nil)
		},
		OnHandoffToBot: func(hCtx context.Context, hReq task.HandoffRequest) (task.HandoffResult, error) {
			return s.HandoffToBot(hCtx, targetBot, targetChat.ID, nextChain, hReq)
		},
	}

	var buf strings.Builder
	runErr := s.runner.Run(runCtx, input, func(u task.Update) {
		if u.Text != "" {
			buf.WriteString(u.Text)
		}
	})

	status := "done"
	summary := strings.TrimSpace(buf.String())
	if runErr != nil {
		status = "failed"
		if summary == "" {
			summary = "交接执行失败：" + runErr.Error()
		}
	} else if summary == "" {
		summary = "已完成交接任务（无文本输出）。"
	}

	_, _ = s.AppendEntry(targetChat.SessionID, "assistant", map[string]any{
		"text":    summary,
		"handoff": true,
		"status":  status,
	})
	s.touchChat(targetChat.ID)

	shortSummary := truncateRunes(summary, 600)
	// 将交接摘要回写到来源 Bot 对话
	if fromChatID != "" {
		if _, fromChat, fErr := s.resolveChat(fromBot.ID, fromChatID); fErr == nil {
			_, _ = s.AppendEntry(fromChat.SessionID, "work_result", map[string]any{
				"handoff":      true,
				"targetBotId":  targetBot.ID,
				"targetHandle": targetBot.Handle,
				"title":        fmt.Sprintf("交接给 @%s（%s）", targetBot.Handle, targetBot.Name),
				"status":       status,
				"summary":      shortSummary,
			})
		}
	}

	res := task.HandoffResult{
		TargetBotID:  targetBot.ID,
		TargetHandle: targetBot.Handle,
		TargetName:   targetBot.Name,
		SessionID:    targetChat.SessionID,
		Status:       status,
		Summary:      shortSummary,
	}
	if runErr != nil {
		return res, runErr
	}
	return res, nil
}

// BuildSSHTool 根据 Bot 的 kind=="ssh" 授权构造 SSH 工具回调；无 SSH 授权或未初始化时返回 nil。
func (s *ChatService) BuildSSHTool(
	bot Bot,
	sessionID string,
	approve func(context.Context, task.ApprovalRequest) (bool, error),
	planOnly bool,
) func(context.Context, string, map[string]any) (string, error) {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	st := s.sshStore
	s.mu.Unlock()
	if st == nil {
		return nil
	}
	var grants []ssh.BotGrant
	for _, g := range bot.Grants {
		if strings.ToLower(strings.TrimSpace(g.Kind)) == "ssh" {
			lvl := strings.ToLower(strings.TrimSpace(g.Level))
			if lvl == "read" || lvl == "exec" {
				grants = append(grants, ssh.BotGrant{ServerID: strings.TrimSpace(g.Target), Level: lvl})
			}
		}
	}
	if len(grants) == 0 {
		return nil
	}
	tc := ssh.ToolContext{
		BotID:     bot.ID,
		SessionID: sessionID,
		Grants:    grants,
		Approve:   approve,
		PlanOnly:  planOnly,
	}
	return func(ctx context.Context, toolName string, args map[string]any) (string, error) {
		return st.ExecuteTool(ctx, tc, toolName, args)
	}
}

func isDangerousApproval(req task.ApprovalRequest) (bool, string) {
	cat := strings.ToLower(strings.TrimSpace(req.Category))
	if cat == "ssh_production" {
		return true, "生产环境 SSH 操作必须人工审批"
	}
	if cat == "ssh_high_risk" {
		return true, "高危 SSH 命令必须人工审批"
	}
	if req.NoCache {
		return true, "该操作已标记为禁止自动放行"
	}
	combined := strings.ToLower(req.Tool + " " + req.Action + " " + req.Target + " " + req.Detail)
	if ok, hr := ssh.HighRiskCommand(combined); ok {
		return true, "命中高危命令：" + hr
	}
	destructiveHints := []string{
		"delete_file", "remove_file", "rm -", "git push --force", "git reset --hard",
		"drop table", "drop database", "format ", "uninstall",
	}
	for _, hint := range destructiveHints {
		if strings.Contains(combined, hint) {
			return true, "破坏性或删除类操作需要人工审批"
		}
	}
	return false, ""
}

// isReadApprovalCategory 判断审批请求是否属于只读访问（工作区外路径、敏感路径或只读工具），
// 这类请求不触犯只读权限，授权范围内直接放行，否则交给人工确认。
func isReadApprovalCategory(catLower, toolLower string) bool {
	switch catLower {
	case "read", "local_read", "sensitive_read":
		return true
	}
	switch toolLower {
	case "read_file", "list_files", "list_dir", "grep", "grep_search", "find_files", "read_image",
		"code_intelligence", "git_status", "git_diff", "search", "explore_codebase":
		return true
	}
	return false
}

// ReadGrantAllows 判断 Bot 的授权是否覆盖对 target 的只读访问：
// 本机授权（computer）覆盖整机，项目/文件夹授权覆盖其目录；敏感路径不经此函数放行。
func ReadGrantAllows(bot Bot, target string) bool {
	target = strings.TrimSpace(target)
	if target == "" {
		return false
	}
	canon, err := resolveRealPath(target)
	if err != nil {
		canon = target
	}
	// 目标可能是尚未创建的子路径；向上解析已存在的父目录，避免 /var 与 /private/var 这类符号链接导致误判。
	if real, realErr := resolveExistingAncestor(canon); realErr == nil {
		canon = real
	}
	for _, g := range bot.Grants {
		level := strings.ToLower(strings.TrimSpace(g.Level))
		if level != "read" && grantRank(level) == 0 {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(g.Kind)) {
		case "computer":
			t := strings.ToLower(strings.TrimSpace(g.Target))
			if t == "" || t == "local" || t == "*" {
				return true
			}
		case "project", "folder":
			gCanon, gErr := resolveRealPath(g.Target)
			if gErr != nil {
				continue
			}
			if real, realErr := resolveExistingAncestor(gCanon); realErr == nil {
				gCanon = real
			}
			if canon == gCanon || strings.HasPrefix(canon, gCanon+string(filepath.Separator)) {
				return true
			}
		}
	}
	return false
}

// resolveExistingAncestor 解析路径的真实位置：存在的部分经符号链接解析，尚未创建的尾部原样拼回。
func resolveExistingAncestor(p string) (string, error) {
	clean := filepath.Clean(p)
	if real, err := filepath.EvalSymlinks(clean); err == nil {
		return real, nil
	}
	rest := ""
	cur := clean
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		rest = filepath.Join(filepath.Base(cur), rest)
		cur = parent
		if real, err := filepath.EvalSymlinks(cur); err == nil {
			return filepath.Join(real, rest), nil
		}
	}
	return clean, nil
}

// BuildApprover 为 Bot 主对话与 bot_work 构造审批代答回调：
// 授权范围内且非破坏性操作自动放行并记入 system(autoApproved=true)；
// 越权、破坏性、越界路径、只读模式写操作、生产 SSH 或高危命令拒绝并推送 bot.approval_required 事件。
func (s *ChatService) BuildApprover(
	bot Bot,
	sessionID, chatID, projectPath string,
	planOnly bool,
) func(ctx context.Context, req task.ApprovalRequest) (bool, error) {
	return func(ctx context.Context, req task.ApprovalRequest) (bool, error) {
		escalate := func(reason string, allowInteractive bool) (bool, error) {
			s.mu.Lock()
			interactive := s.interactive && allowInteractive
			if interactive {
				if s.pending == nil {
					s.pending = make(map[string]*pendingApproval)
				}
			}
			s.mu.Unlock()
			if !interactive {
				if !allowInteractive {
					// 权限级别硬性拦截（如只读模式下的写入/命令）：没有可审批项，不推送审批事件，避免界面出现"等待审批"假象。
					_, _ = s.AppendEntry(sessionID, "system", map[string]any{
						"approvalBlocked": true,
						"tool":            req.Tool,
						"target":          req.Target,
						"reason":          reason,
						"text":            fmt.Sprintf("已按当前权限拦截（%s）：%s", req.Tool, reason),
					})
					return false, fmt.Errorf("%w：%s", ErrApprovalBlocked, reason)
				}
				_, _ = s.AppendEntry(sessionID, "system", map[string]any{
					"approvalRequired": true,
					"tool":             req.Tool,
					"target":           req.Target,
					"reason":           reason,
					"text":             fmt.Sprintf("已拦截并升级审批（%s）：%s", req.Tool, reason),
				})
				s.emit("bot:"+bot.ID, "bot.approval_required", map[string]any{
					"botId":     bot.ID,
					"chatId":    chatID,
					"sessionId": sessionID,
					"request":   req,
					"reason":    reason,
				})
				return false, fmt.Errorf("%w：%s", ErrApprovalNeeded, reason)
			}

			approvalID := newID("aprv")
			pending := &pendingApproval{decision: make(chan bool, 1)}
			s.mu.Lock()
			s.pending[approvalID] = pending
			s.mu.Unlock()
			_, _ = s.AppendEntry(sessionID, "system", map[string]any{
				"approvalRequired": true,
				"approvalId":       approvalID,
				"status":           "pending",
				"tool":             req.Tool,
				"action":           req.Action,
				"target":           req.Target,
				"reason":           reason,
				"text":             fmt.Sprintf("等待人工审批（%s）：%s", req.Tool, reason),
			})
			s.emit("bot:"+bot.ID, "bot.approval_required", map[string]any{
				"botId":      bot.ID,
				"chatId":     chatID,
				"sessionId":  sessionID,
				"approvalId": approvalID,
				"request":    req,
				"tool":       req.Tool,
				"action":     req.Action,
				"target":     req.Target,
				"reason":     reason,
			})

			allowed := false
			cancelled := false
			timedOut := false
			timer := time.NewTimer(10 * time.Minute)
			select {
			case allowed = <-pending.decision:
			case <-ctx.Done():
				cancelled = true
			case <-timer.C:
				timedOut = true
			}
			timer.Stop()
			s.mu.Lock()
			delete(s.pending, approvalID)
			s.mu.Unlock()

			status := "denied"
			text := fmt.Sprintf("人工已拒绝（%s）：%s", req.Tool, reason)
			if allowed {
				status = "allowed"
				text = fmt.Sprintf("人工已允许本次（%s）：%s", req.Tool, reason)
			} else if cancelled {
				status = "cancelled"
				text = fmt.Sprintf("审批已取消（%s）：%s", req.Tool, reason)
			} else if timedOut {
				status = "timeout"
				text = fmt.Sprintf("审批超时未处理，已拒绝（%s）：%s", req.Tool, reason)
			}
			_, _ = s.AppendEntry(sessionID, "system", map[string]any{
				"approvalResolved": true,
				"approvalId":       approvalID,
				"status":           status,
				"allowed":          allowed,
				"tool":             req.Tool,
				"action":           req.Action,
				"target":           req.Target,
				"text":             text,
			})
			s.emit("bot:"+bot.ID, "bot.approval_resolved", map[string]any{
				"botId":      bot.ID,
				"chatId":     chatID,
				"sessionId":  sessionID,
				"approvalId": approvalID,
				"status":     status,
				"allowed":    allowed,
				"tool":       req.Tool,
				"action":     req.Action,
				"target":     req.Target,
			})
			if allowed {
				return true, nil
			}
			if cancelled {
				if err := ctx.Err(); err != nil {
					return false, err
				}
				return false, fmt.Errorf("%w：%s", ErrApprovalNeeded, reason)
			}
			// 用户拒绝或超时：按普通工具拒绝返回，让模型与外部 Agent 继续本轮而不必中断会话。
			return false, nil
		}

		chatLevel := strings.ToLower(strings.TrimSpace(bot.ChatLevel))
		fullAccess := chatLevel == "full"
		// 工作区访问（兼容旧值 write）：授权内可自动改文件，但执行命令一律先人工确认。
		workspaceOnly := chatLevel == "workspace" || chatLevel == "write" 

		autoApprove := func(note string) (bool, error) {
			// 「逐次审批」模式：即使操作在 Bot 授权范围内，也不自动放行，改为挂起等待人工确认。
			if strings.EqualFold(strings.TrimSpace(bot.ChatLevel), "ask") {
				return escalate("当前为逐次审批模式，操作前需你确认（"+note+"）", true)
			}
			_, _ = s.AppendEntry(sessionID, "system", map[string]any{
				"autoApproved": true,
				"tool":         req.Tool,
				"action":       req.Action,
				"target":       req.Target,
				"text":         fmt.Sprintf("已按 Bot 授权自动批准（%s）：%s", req.Tool, note),
			})
			return true, nil
		}

		if dangerous, reason := isDangerousApproval(req); dangerous {
			// 「完全访问」模式：授权范围内的普通危险操作（如删除、强制推送）仍继续走下方授权校验并自动放行；
			// SSH、敏感文件、电脑/浏览器操控等标记 NoCache 的操作始终需要人工审批，不被完全访问绕过。
			if !(fullAccess && !req.NoCache) {
				return escalate(reason, true)
			}
		}

		toolLower := strings.ToLower(strings.TrimSpace(req.Tool))
		catLower := strings.ToLower(strings.TrimSpace(req.Category))

		// 读取类审批（工作区外路径或敏感文件）：Bot 授权覆盖则自动放行，否则交给人工确认；
		// 读取不违反只读模式，因此即使当前为只读，也允许进入人工审批而不是直接拒绝。
		if isReadApprovalCategory(catLower, toolLower) {
			if catLower == "sensitive_read" {
				return escalate("读取敏感文件或目录需要人工确认："+req.Target, true)
			}
			if ReadGrantAllows(bot, req.Target) {
				return autoApprove("授权范围内只读访问")
			}
			return escalate("读取授权范围外的路径需要人工确认："+req.Target, true)
		}

		// PlanOnly / 只读对话禁止自动批准任何写入或命令执行
		if planOnly {
			return escalate("当前处于只读模式（PlanOnly），禁止写入或执行命令", false)
		}

		// SSH 非生产普通 exec 命令若在授权内且未命中高危，仍需升级给人工审批以颁发首条租约（不绕过 SSH 策略）
		if catLower == "ssh_exec" || strings.HasPrefix(toolLower, "ssh_") {
			return escalate("远程 SSH 执行操作需要人工确认", true)
		}

		// 文件写入/编辑：校验目标路径在写授权范围内
		if catLower == "file_write" || toolLower == "write_file" || toolLower == "edit_file" || toolLower == "apply_patch" {
			targetPath := strings.TrimSpace(req.Target)
			if targetPath == "" {
				targetPath = projectPath
			} else if !filepath.IsAbs(targetPath) && strings.TrimSpace(projectPath) != "" {
				targetPath = filepath.Join(projectPath, targetPath)
			}
			checkDir := targetPath
			if targetPath != "" && targetPath != projectPath {
				checkDir = filepath.Dir(targetPath)
			}
			if _, _, err := CheckWorkGrant(bot, checkDir); err != nil {
				return escalate("目标路径超出 Bot 写权限范围："+targetPath, true)
			}
			return autoApprove("授权项目内文件写入")
		}

		// 命令执行：必须具备 commands 或 full 授权；工作区访问模式下即使有授权也先询问。
		if catLower == "command" || toolLower == "run_command" {
			checkPath := strings.TrimSpace(projectPath)
			if checkPath == "" {
				checkPath = strings.TrimSpace(req.Target)
			}
			_, level, err := CheckWorkGrant(bot, checkPath)
			if err != nil || (level != "commands" && level != "full") {
				return escalate("Bot 缺少 commands/full 命令执行授权", true)
			}
			if workspaceOnly {
				return escalate("当前为工作区访问模式，执行命令前需要你确认", true)
			}
			return autoApprove("授权范围内普通命令执行")
		}

		return escalate("未在自动批准白名单内，需人工确认", true)
	}
}
