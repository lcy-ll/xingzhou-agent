// 多 Bot 团队协作控制面：提供流水线与独立评议模式启动、隔离 Worktree 生命周期、取消、单步重试、人工返工与重启恢复。
package task

import (
	"context"
	"fmt"
	"os"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/workspace"
)

const (
	teamInvestigator = "investigator"
	teamImplementer  = "implementer"
	teamReviewer     = "reviewer"
	teamDeliberator  = "deliberator"

	teamModePipeline   = "pipeline"
	teamModeDeliberate = "deliberate"
	teamStatusPaused   = "paused"

	maxTeamHelpers   = 3
	defaultMaxRework = 2
	maxTeamRework    = 10
	// 协作进行中用户可追加补充要求：单条最多 2000 字、最多保留 20 条。
	maxTeamNotes     = 20
	maxTeamNoteRunes = 2000
)

// TeamInput 描述发起一次多 Bot 团队协作所需的项目、幂等请求 ID、目标、指挥官与协作人员 Bot 及模式选项。
type TeamInput struct {
	ProjectID       string   `json:"projectId"`
	RequestID       string   `json:"requestId"`
	Goal            string   `json:"goal"`
	LeadID          string   `json:"leadId"`
	HelperIDs       []string `json:"helperIds"`
	RequireApproval bool     `json:"requireApproval"`
	Mode            string   `json:"mode,omitempty"`
	MaxRework       *int     `json:"maxRework,omitempty"`
	UseWorktree     bool     `json:"useWorktree,omitempty"`
}

// TeamStep 记录团队协作中单个 Bot 在某一角色与返工轮次上的执行状态、结论摘要与涉及文件。
type TeamStep struct {
	ID              string   `json:"id,omitempty"`
	ChatID          string   `json:"chatId"`
	Name            string   `json:"name"`
	ModelID         string   `json:"modelId,omitempty"`
	Role            string   `json:"role"`
	Round           int      `json:"round,omitempty"`
	Attempts        int      `json:"attempts,omitempty"`
	TaskID          string   `json:"taskId,omitempty"`
	Status          string   `json:"status"`
	Verdict         string   `json:"verdict,omitempty"`
	Feedback        string   `json:"feedback,omitempty"`
	Excerpt         string   `json:"excerpt,omitempty"`
	Files           []string `json:"files,omitempty"`
	WaitingApproval string   `json:"waitingApproval,omitempty"`
	// Stance 为独立评议成员在回复末尾声明的结构化立场（解析后从正文中移除）。
	Stance *GroupStance `json:"stance,omitempty"`
	// Usage 记录该步骤任务的 token 消耗与上下文峰值。
	Usage *Usage `json:"usage,omitempty"`
}

// TeamNote 记录用户在协作进行中追加的补充要求，会随后的步骤简报与返工轮次一并传给 Bot。
type TeamNote struct {
	ID        string    `json:"id"`
	Text      string    `json:"text"`
	CreatedAt time.Time `json:"createdAt"`
}

// DeletedChat 记录已删除会话（含项目 Bot）的简要信息，供指挥台历史记录查看。
type DeletedChat struct {
	ChatID    string    `json:"chatId"`
	Title     string    `json:"title"`
	ProjectID string    `json:"projectId"`
	ModelID   string    `json:"modelId,omitempty"`
	DeletedAt time.Time `json:"deletedAt"`
}

// TeamHistoryResult 汇总项目下已归档的协作与被删除的会话记录。
type TeamHistoryResult struct {
	Teams        []TeamRun     `json:"teams"`
	DeletedChats []DeletedChat `json:"deletedChats"`
}

// TeamRun 表示一次完整的多 Bot 协作运行实例，包含当前阶段、返工轮次、隔离 worktree 信息与步骤列表。
type TeamRun struct {
	TeamInput
	ID             string     `json:"id"`
	Status         string     `json:"status"`
	ReworkRound    int        `json:"reworkRound,omitempty"`
	WorktreePath   string     `json:"worktreePath,omitempty"`
	WorktreeBranch string     `json:"worktreeBranch,omitempty"`
	WorktreeStatus string     `json:"worktreeStatus,omitempty"`
	Archived       bool       `json:"archived,omitempty"`
	ArchivedAt     *time.Time `json:"archivedAt,omitempty"`
	Steps          []TeamStep `json:"steps"`
	Error          string     `json:"error,omitempty"`
	// Paused 表示已请求或处于暂停：阶段边界处不再派发下一阶段，等待恢复。
	Paused bool `json:"paused,omitempty"`
	// Notes 为进行中追加的补充要求，按时间顺序保留。
	Notes []TeamNote `json:"notes,omitempty"`
	// Outcome 记录协作结果（独立评议为 consensus / different_views；工程协作结束为 passed / needs_decision / accepted）。
	Outcome string `json:"outcome,omitempty"`
	// Conclusion 为协作结束时的结论摘要（评议立场汇总或审查结果摘要）。
	Conclusion string `json:"conclusion,omitempty"`
	// Usage 为所有步骤 token 消耗的汇总（快照时实时计算，归档时持久化）。
	Usage     *Usage    `json:"usage,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

func normalizeTeamMode(mode string) string {
	switch strings.TrimSpace(mode) {
	case "", teamModePipeline:
		return teamModePipeline
	case teamModeDeliberate:
		return teamModeDeliberate
	default:
		return ""
	}
}

func (team *TeamRun) normalizedMode() string {
	if team.Mode == teamModeDeliberate {
		return teamModeDeliberate
	}
	return teamModePipeline
}

// teamReworkLimit 解析自动返工轮次上限：未填写时用默认 2 轮，显式数值夹取到 0 至 maxTeamRework。
func teamReworkLimit(mode string, raw *int) int {
	if normalizeTeamMode(mode) != teamModePipeline {
		return 0
	}
	if raw == nil {
		return defaultMaxRework
	}
	return max(0, min(*raw, maxTeamRework))
}

func (team *TeamRun) effectiveMaxRework() int {
	return teamReworkLimit(team.Mode, team.MaxRework)
}

func (team *TeamRun) activeRole() string {
	switch team.Status {
	case "investigating":
		return teamInvestigator
	case "implementing":
		return teamImplementer
	case "reviewing":
		return teamReviewer
	case "deliberating":
		return teamDeliberator
	default:
		return ""
	}
}

// StartTeam 校验参数与并发约束、按需在锁外创建隔离 Git worktree，随后占锁锁定参战 Bot 并启动首阶段。
func (s *Service) StartTeam(input TeamInput) (TeamRun, error) {
	input.Goal = strings.TrimSpace(input.Goal)
	mode := normalizeTeamMode(input.Mode)
	if mode == "" {
		return TeamRun{}, fail("invalid_params", "不支持的协作模式。")
	}
	input.Mode = mode
	if mode == teamModeDeliberate {
		input.UseWorktree = false
	}
	if input.MaxRework != nil && (*input.MaxRework < 0 || *input.MaxRework > maxTeamRework) {
		return TeamRun{}, fail("invalid_params", fmt.Sprintf("自动返工轮次请设置在 0 至 %d 轮之间。", maxTeamRework))
	}
	if input.Goal == "" || utf8.RuneCountInString(input.Goal) > 6000 ||
		input.RequestID == "" || len(input.RequestID) > 128 ||
		len(input.HelperIDs) == 0 || len(input.HelperIDs) > maxTeamHelpers {
		return TeamRun{}, fail("invalid_params", "请填写最多 6000 字的目标，并选择一至三个协作人员。")
	}

	// 先在锁内检查幂等与前置条件，必要时在锁外创建 Git Worktree 以避免阻塞引擎主锁。
	var worktreeRepoDir, profileDir, branch string
	var needWorktree bool
	s.mu.Lock()
	if snap, found, err := s.findExistingTeamLocked(input); found || err != nil {
		s.mu.Unlock()
		return snap, err
	}
	proj := s.project(&input.ProjectID)
	if proj == nil {
		s.mu.Unlock()
		return TeamRun{}, fail("not_found", "未找到指定项目。")
	}
	if err := s.validateTeamStartLocked(input); err != nil {
		s.mu.Unlock()
		return TeamRun{}, err
	}
	if input.UseWorktree {
		needWorktree = true
		worktreeRepoDir = proj.Path
		if s.db != nil {
			profileDir = s.db.ProfileDir()
		} else {
			profileDir = os.TempDir()
		}
		branch = fmt.Sprintf("xz-team-%d", time.Now().UnixNano())
	}
	s.mu.Unlock()

	var worktreePath string
	if needWorktree {
		wtCtx, cancel := context.WithTimeout(s.ctx, 20*time.Second)
		s.repoMu.Lock()
		path, err := workspace.CreateTeamWorktree(wtCtx, worktreeRepoDir, profileDir, branch)
		s.repoMu.Unlock()
		cancel()
		if err != nil {
			return TeamRun{}, fail("git_error", "无法创建协作隔离 Worktree（请确认项目是已初始化的 Git 仓库）："+err.Error())
		}
		worktreePath = path
	}

	cleanupWorktree := func() {
		if worktreePath != "" {
			wtCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			s.repoMu.Lock()
			_ = workspace.DiscardTeamWorktree(wtCtx, worktreeRepoDir, worktreePath, branch)
			s.repoMu.Unlock()
			cancel()
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if snap, found, err := s.findExistingTeamLocked(input); found || err != nil {
		cleanupWorktree()
		return snap, err
	}
	if err := s.validateTeamStartLocked(input); err != nil {
		cleanupWorktree()
		return TeamRun{}, err
	}

	botIDs := append(slices.Clone(input.HelperIDs), input.LeadID)
	var steps []TeamStep
	if mode == teamModeDeliberate {
		// 独立评议模式：发起 Bot 与所有选中 Bot 背靠背并行只读评议。
		ordered := append([]string{input.LeadID}, slices.Clone(input.HelperIDs)...)
		for i, id := range ordered {
			state := s.chats[id]
			steps = append(steps, TeamStep{
				ID:      fmt.Sprintf("step-%d", i),
				ChatID:  id,
				Name:    state.chat.Title,
				ModelID: state.chat.BotModelID,
				Role:    teamDeliberator,
				Status:  "queued",
			})
		}
	} else {
		// 工程协作：指挥官（LeadID）专职下发任务与审查验收；协作人员（HelperIDs）先并行只读调查，
		// 第一位协作人员负责开发实现与返工修复，完成后交指挥官审查。
		for i, id := range input.HelperIDs {
			state := s.chats[id]
			steps = append(steps, TeamStep{
				ID:      fmt.Sprintf("step-%d", i),
				ChatID:  id,
				Name:    state.chat.Title,
				ModelID: state.chat.BotModelID,
				Role:    teamInvestigator,
				Status:  "queued",
			})
		}
		developer := s.chats[input.HelperIDs[0]]
		steps = append(steps, TeamStep{
			ID:      fmt.Sprintf("step-%d", len(steps)),
			ChatID:  input.HelperIDs[0],
			Name:    developer.chat.Title,
			ModelID: developer.chat.BotModelID,
			Role:    teamImplementer,
			Status:  "queued",
		})
		commander := s.chats[input.LeadID]
		steps = append(steps, TeamStep{
			ID:      fmt.Sprintf("step-%d", len(steps)),
			ChatID:  input.LeadID,
			Name:    commander.chat.Title,
			ModelID: commander.chat.BotModelID,
			Role:    teamReviewer,
			Status:  "queued",
		})
	}

	now := time.Now().UTC()
	initialStatus := "investigating"
	if mode == teamModeDeliberate {
		initialStatus = "deliberating"
	}
	team := &TeamRun{
		TeamInput:      input,
		ID:             s.id("team"),
		Status:         initialStatus,
		WorktreePath:   worktreePath,
		WorktreeBranch: branch,
		Steps:          steps,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	if worktreePath != "" {
		team.WorktreeStatus = "active"
	}
	if err := s.save(change{"team", team.ID, *team}); err != nil {
		cleanupWorktree()
		return TeamRun{}, err
	}
	s.teams[team.ID] = team
	for _, id := range botIDs {
		s.chats[id].teamID = team.ID
	}
	if err := s.startTeamPhase(team); err != nil {
		s.finishTeam(team, "failed", ProtocolError(err).Message)
		return s.teamSnapshot(team), s.storageFailure
	}
	return s.teamSnapshot(team), nil
}

// findExistingTeamLocked 在持有 s.mu 下按 RequestID 检查协作指令是否已存在及参数是否冲突。
func (s *Service) findExistingTeamLocked(input TeamInput) (TeamRun, bool, error) {
	for _, existing := range s.teams {
		if existing.RequestID != input.RequestID {
			continue
		}
		if existing.Goal != input.Goal || existing.ProjectID != input.ProjectID ||
			existing.LeadID != input.LeadID || !slices.Equal(existing.HelperIDs, input.HelperIDs) ||
			existing.RequireApproval != input.RequireApproval || existing.normalizedMode() != input.Mode ||
			existing.UseWorktree != input.UseWorktree ||
			existing.effectiveMaxRework() != teamReworkLimit(input.Mode, input.MaxRework) {
			return TeamRun{}, true, fail("conflict", "该指令 ID 已用于另一条协作指令。")
		}
		return s.teamSnapshot(existing), true, nil
	}
	return TeamRun{}, false, nil
}

// validateTeamStartLocked 在持有 s.mu 下校验同项目并行协作的 Worktree 隔离要求、活跃任务配额及参战 Bot 资格。
func (s *Service) validateTeamStartLocked(input TeamInput) error {
	if s.project(&input.ProjectID) == nil {
		return fail("not_found", "未找到指定项目。")
	}
	if input.Mode != teamModeDeliberate && !input.UseWorktree {
		for _, existing := range s.teams {
			if existing.ProjectID != input.ProjectID || existing.normalizedMode() == teamModeDeliberate {
				continue
			}
			if existing.activeRole() != "" || existing.Status == teamStatusPaused {
				return fail("invalid_params", "该项目已有工程协作在执行，新协作需要开启独立 Worktree 隔离改动。")
			}
		}
	}
	parallelNeed := len(input.HelperIDs)
	if input.Mode == teamModeDeliberate {
		parallelNeed = len(input.HelperIDs) + 1
	}
	if s.active+parallelNeed > MaxActiveTasks {
		return fail("busy", "执行中的任务较多，请等部分任务完成后再发令。")
	}
	botIDs := append(slices.Clone(input.HelperIDs), input.LeadID)
	seen := map[string]bool{}
	for _, id := range botIDs {
		state := s.chats[id]
		if seen[id] || state == nil || state.chat.Archived || state.chat.BotModelID == "" ||
			state.chat.ProjectID == nil || *state.chat.ProjectID != input.ProjectID {
			return fail("invalid_params", "指挥官和协作人员须是同一项目下不同的在用 Bot。")
		}
		if state.active != nil || state.teamID != "" {
			return fail("busy", "所选 Bot 正在处理任务。")
		}
		model := s.modelByID(state.chat.BotModelID)
		if model == nil {
			return fail("model_not_configured", "「"+state.chat.Title+"」的模型已移除，请更新设置。")
		}
		// 指挥官需要只读审查、协作人员需要只读调查，两者都要求模型支持只读模式。
		if model.CLIEngineID != "" && !model.CLICanReview {
			return fail("invalid_params", "「"+state.chat.Title+"」的 CLI 不支持只读模式，无法参与协作，请改用支持只读的 Bot 或 API 模型。")
		}
		seen[id] = true
	}
	return nil
}

// Teams 加锁按创建时间倒序返回指定项目最近最多 20 条团队协作快照。
func (s *Service) Teams(projectID string) []TeamRun {
	s.mu.Lock()
	defer s.mu.Unlock()
	var matched []*TeamRun
	for _, team := range s.teams {
		if team.ProjectID == projectID && !team.Archived {
			matched = append(matched, team)
		}
	}
	sort.Slice(matched, func(i, j int) bool { return matched[i].CreatedAt.After(matched[j].CreatedAt) })
	out := make([]TeamRun, 0, min(len(matched), 20))
	for _, team := range matched[:min(len(matched), 20)] {
		out = append(out, s.teamSnapshot(team))
	}
	return out
}

// TeamHistory 返回项目下已归档的协作记录与被删除的会话记录，供指挥台历史记录查看。
func (s *Service) TeamHistory(projectID string) TeamHistoryResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	archived := make([]*TeamRun, 0)
	for _, team := range s.teams {
		if team.ProjectID == projectID && team.Archived {
			archived = append(archived, team)
		}
	}
	sort.Slice(archived, func(i, j int) bool {
		return archivedTime(archived[i]).After(archivedTime(archived[j]))
	})
	teams := make([]TeamRun, 0, min(len(archived), 20))
	for _, team := range archived[:min(len(archived), 20)] {
		teams = append(teams, s.teamSnapshot(team))
	}
	deleted := make([]DeletedChat, 0)
	for _, item := range s.deletedChats {
		if item.ProjectID == projectID {
			deleted = append(deleted, item)
		}
	}
	sort.SliceStable(deleted, func(i, j int) bool { return deleted[i].DeletedAt.After(deleted[j].DeletedAt) })
	if len(deleted) > 50 {
		deleted = deleted[:50]
	}
	return TeamHistoryResult{Teams: teams, DeletedChats: deleted}
}

// archivedTime 返回协作归档时间，旧记录缺少归档时间时退回最近更新时间用于排序。
func archivedTime(team *TeamRun) time.Time {
	if team.ArchivedAt != nil {
		return *team.ArchivedAt
	}
	return team.UpdatedAt
}

// CancelTeam 加锁中止进行中的团队协作、取消活动子任务并释放参战 Bot 占用。
func (s *Service) CancelTeam(id string) (TeamRun, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	team := s.teams[id]
	if team == nil {
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if team.activeRole() != "" || team.Status == teamStatusPaused {
		s.finishTeam(team, "cancelled", "")
	}
	return s.teamSnapshot(team), s.storageFailure
}

// RetryTeamStep 单步重试：在协作失败、中断或停止后，从指定未完成步骤重新启动并继续推进后续阶段。
func (s *Service) RetryTeamStep(teamID string, stepIndex int) (TeamRun, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	team := s.teams[teamID]
	if team == nil {
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if team.Archived {
		return TeamRun{}, fail("invalid_params", "该协作已归档（参与 Bot 已删除），仅可在历史记录中查看。")
	}
	if team.activeRole() != "" {
		return TeamRun{}, fail("busy", "协作仍在执行中，无需重试。")
	}
	if stepIndex < 0 || stepIndex >= len(team.Steps) {
		return TeamRun{}, fail("invalid_params", "无效的协作步骤序号。")
	}
	if team.WorktreePath != "" && team.WorktreeStatus != "active" {
		return TeamRun{}, fail("invalid_params", "隔离 Worktree 已合并或清理，请发起新的协作指令。")
	}
	for _, existing := range s.teams {
		if existing.ID != team.ID && existing.ProjectID == team.ProjectID &&
			existing.normalizedMode() != teamModeDeliberate && team.WorktreePath == "" && existing.WorktreePath == "" &&
			(existing.activeRole() != "" || existing.Status == teamStatusPaused) {
			return TeamRun{}, fail("invalid_params", "该项目已有另一条未使用隔离 Worktree 的工程协作在执行，请等它结束或先停止。")
		}
	}
	target := &team.Steps[stepIndex]
	if err := s.reserveTeamBotsLocked(team); err != nil {
		return TeamRun{}, err
	}
	target.TaskID = ""
	target.Status = "queued"
	target.Verdict = ""
	target.Stance = nil
	target.Attempts++
	team.ReworkRound = target.Round
	team.Error = ""
	team.Paused = false
	team.Outcome = ""
	team.Conclusion = ""
	team.Status = phaseStatusForRole(target.Role)
	team.UpdatedAt = time.Now().UTC()
	if err := s.save(change{"team", team.ID, *team}); err != nil {
		s.releaseTeamBotsLocked(team)
		return TeamRun{}, err
	}
	if err := s.startTeamPhase(team); err != nil {
		s.finishTeam(team, "failed", ProtocolError(err).Message)
		return s.teamSnapshot(team), s.storageFailure
	}
	return s.teamSnapshot(team), nil
}

// resumableTeamLocked 判断普通消息是否发给了中断/失败/停止协作中下一个未完成步骤的负责 Bot；
// 命中时返回对应团队与步骤序号，让消息直接接回协作继续执行剩余阶段。
func (s *Service) resumableTeamLocked(input SendInput) (*TeamRun, int, bool) {
	chat := s.chats[input.ChatID]
	if chat == nil || chat.teamID != "" || chat.active != nil || chat.sent[input.ClientMessageID] != nil {
		return nil, 0, false
	}
	if chat.chat.ProjectID == nil {
		return nil, 0, false
	}
	var picked *TeamRun
	pickedStep := -1
	for _, team := range s.teams {
		if team.Archived {
			continue
		}
		switch team.Status {
		case "interrupted", "failed", "cancelled":
		default:
			continue
		}
		if team.ProjectID != *chat.chat.ProjectID {
			continue
		}
		idx := s.firstPendingTeamStepLocked(team)
		if idx < 0 || team.Steps[idx].ChatID != input.ChatID {
			continue
		}
		if team.WorktreePath == "" {
			conflict := false
			for _, other := range s.teams {
				if other.ID != team.ID && other.ProjectID == team.ProjectID &&
					other.normalizedMode() != teamModeDeliberate && other.WorktreePath == "" &&
					(other.activeRole() != "" || other.Status == teamStatusPaused) {
					conflict = true
					break
				}
			}
			if conflict {
				continue
			}
		}
		// 其他协作只要使用不同 Bot 即可并行，重试与恢复不再受同项目其他协作占用限制；
		// 具体参战 Bot 占用由 reserveTeamBotsLocked 校验。
		if picked == nil || team.UpdatedAt.After(picked.UpdatedAt) {
			picked, pickedStep = team, idx
		}
	}
	if picked == nil {
		return nil, 0, false
	}
	return picked, pickedStep, true
}

// firstPendingTeamStepLocked 返回团队中第一个尚未完成的步骤序号；全部完成或任务记录不可查时返回 -1。
func (s *Service) firstPendingTeamStepLocked(team *TeamRun) int {
	for i, step := range team.Steps {
		if step.TaskID == "" {
			return i
		}
		run := s.runs[step.TaskID]
		if run == nil {
			return -1
		}
		if run.record.Status != "completed" {
			return i
		}
	}
	return -1
}

// resumeTeamWithMessageLocked 在持有 s.mu 下把用户消息并入中断协作的下一个未完成步骤并重新派发。
func (s *Service) resumeTeamWithMessageLocked(team *TeamRun, stepIndex int, input SendInput) (SendResult, error) {
	target := &team.Steps[stepIndex]
	if err := s.reserveTeamBotsLocked(team); err != nil {
		return SendResult{}, err
	}
	target.TaskID = ""
	target.Status = "queued"
	target.Verdict = ""
	target.Stance = nil
	target.Attempts++
	team.ReworkRound = target.Round
	team.Error = ""
	team.Paused = false
	team.Outcome = ""
	team.Conclusion = ""
	team.Status = phaseStatusForRole(target.Role)
	team.UpdatedAt = time.Now().UTC()
	if err := s.save(change{"team", team.ID, *team}); err != nil {
		s.releaseTeamBotsLocked(team)
		return SendResult{}, err
	}
	brief := s.teamBrief(team, stepIndex)
	if text := strings.TrimSpace(input.Text); text != "" {
		brief += "\n\n用户补充指令\n" + text
	}
	next := input
	next.Text = brief
	next.PlanOnly = target.Role != teamImplementer
	next.RetryTaskID = ""
	next.RequireApproval = team.RequireApproval
	result, err := s.sendLocked(next, team, stepIndex)
	if err != nil {
		s.finishTeam(team, "failed", ProtocolError(err).Message)
		return SendResult{}, err
	}
	return result, nil
}

// AcceptTeam 接受协作当前结果：将待人工决策的协作标记为已完成并清空决策提示，参战 Bot 保持释放状态。
func (s *Service) AcceptTeam(teamID string) (TeamRun, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	team := s.teams[teamID]
	if team == nil {
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if team.Archived {
		return TeamRun{}, fail("invalid_params", "该协作已归档（参与 Bot 已删除），仅可在历史记录中查看。")
	}
	if team.Status != "needs_decision" {
		return TeamRun{}, fail("invalid_params", "只有待人工决策的协作可以接受当前结果。")
	}
	team.Status = "completed"
	team.Outcome = "accepted"
	team.Conclusion = "用户已接受当前结果。"
	team.Error = ""
	team.UpdatedAt = time.Now().UTC()
	if err := s.save(change{"team", team.ID, *team}); err != nil {
		return TeamRun{}, err
	}
	return s.teamSnapshot(team), nil
}

// PauseTeam 请求暂停进行中的工程协作：当前阶段继续执行到结束，之后不再自动派发下一阶段，等待恢复。
func (s *Service) PauseTeam(teamID string) (TeamRun, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	team := s.teams[teamID]
	if team == nil {
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if team.Archived {
		return TeamRun{}, fail("invalid_params", "该协作已归档（参与 Bot 已删除），仅可在历史记录中查看。")
	}
	if team.normalizedMode() != teamModePipeline {
		return TeamRun{}, fail("invalid_params", "独立评议各成员并行执行，暂不支持暂停。")
	}
	if team.Status == teamStatusPaused || team.Paused {
		return s.teamSnapshot(team), nil
	}
	if team.activeRole() == "" {
		return TeamRun{}, fail("invalid_params", "协作当前没有在执行，无法暂停。")
	}
	team.Paused = true
	team.UpdatedAt = time.Now().UTC()
	if err := s.save(change{"team", team.ID, *team}); err != nil {
		return TeamRun{}, err
	}
	return s.teamSnapshot(team), nil
}

// ResumeTeam 继续已暂停或已请求暂停的协作：若当前阶段已结束，则从下一个未开始步骤重新派发并继续后续阶段。
func (s *Service) ResumeTeam(teamID string) (TeamRun, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	team := s.teams[teamID]
	if team == nil {
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if team.Archived {
		return TeamRun{}, fail("invalid_params", "该协作已归档（参与 Bot 已删除），仅可在历史记录中查看。")
	}
	if team.Status != teamStatusPaused && !team.Paused {
		return TeamRun{}, fail("invalid_params", "协作当前未暂停。")
	}
	now := time.Now().UTC()
	if team.Status != teamStatusPaused {
		// 当前阶段仍在执行，只需取消暂停标记，阶段结束后会照常推进。
		team.Paused = false
		team.UpdatedAt = now
		if err := s.save(change{"team", team.ID, *team}); err != nil {
			return TeamRun{}, err
		}
		return s.teamSnapshot(team), nil
	}
	idx := s.firstPendingTeamStepLocked(team)
	team.Paused = false
	team.UpdatedAt = now
	if idx < 0 {
		team.Status = "completed"
		if err := s.save(change{"team", team.ID, *team}); err != nil {
			return TeamRun{}, err
		}
		return s.teamSnapshot(team), nil
	}
	team.Status = phaseStatusForRole(team.Steps[idx].Role)
	if err := s.save(change{"team", team.ID, *team}); err != nil {
		return TeamRun{}, err
	}
	if err := s.startTeamPhase(team); err != nil {
		s.finishTeam(team, "failed", ProtocolError(err).Message)
		return s.teamSnapshot(team), s.storageFailure
	}
	return s.teamSnapshot(team), nil
}

// AddTeamNote 为进行中或已暂停的协作追加用户补充要求：持久化后纳入后续步骤简报，并尽量同步注入正在运行的步骤。
func (s *Service) AddTeamNote(teamID, text string) (TeamRun, error) {
	text = strings.TrimSpace(text)
	if text == "" || utf8.RuneCountInString(text) > maxTeamNoteRunes {
		return TeamRun{}, fail("invalid_params", "请填写 1 至 2000 字的补充要求。")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	team := s.teams[teamID]
	if team == nil {
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if team.Archived {
		return TeamRun{}, fail("invalid_params", "该协作已归档（参与 Bot 已删除），仅可在历史记录中查看。")
	}
	if team.activeRole() == "" && team.Status != teamStatusPaused {
		return TeamRun{}, fail("invalid_params", "只有进行中或已暂停的协作可以追加要求。")
	}
	if len(team.Notes) >= maxTeamNotes {
		return TeamRun{}, fail("invalid_params", "补充要求数量已达上限。")
	}
	now := time.Now().UTC()
	team.Notes = append(team.Notes, TeamNote{ID: s.id("tnote"), Text: text, CreatedAt: now})
	team.UpdatedAt = now
	if err := s.save(change{"team", team.ID, *team}); err != nil {
		return TeamRun{}, err
	}
	if team.activeRole() != "" {
		for i := range team.Steps {
			run := s.runs[team.Steps[i].TaskID]
			if run == nil || run.chat.active != run || run.record.Status != "running" || run.closing || s.db == nil {
				continue
			}
			if len(run.user.Text)+len(text)+20 > MaxTextBytes {
				continue
			}
			run.steering = append(run.steering, text)
			run.user.Text += "\n\n补充要求\n" + text
			_ = s.appendEvent(run, "task.steered", map[string]string{"text": text}, change{"message", run.user.ID, *run.user})
		}
	}
	return s.teamSnapshot(team), nil
}

// ReworkTeam 人工打回返工：在协作完成或触达自动返工上限后，附带人工意见追加新一轮「实现 → 复核」。
func (s *Service) ReworkTeam(teamID, feedback string) (TeamRun, error) {
	feedback = strings.TrimSpace(feedback)
	if feedback == "" || utf8.RuneCountInString(feedback) > 4000 {
		return TeamRun{}, fail("invalid_params", "请填写 1 至 4000 字的返工意见。")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	team := s.teams[teamID]
	if team == nil {
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if team.Archived {
		return TeamRun{}, fail("invalid_params", "该协作已归档（参与 Bot 已删除），仅可在历史记录中查看。")
	}
	if team.activeRole() != "" || team.Status == teamStatusPaused {
		return TeamRun{}, fail("busy", "协作仍在执行或暂停中，请先继续或停止。")
	}
	if team.normalizedMode() != teamModePipeline {
		return TeamRun{}, fail("invalid_params", "独立评议模式不支持返工闭环。")
	}
	if team.WorktreePath != "" && team.WorktreeStatus != "active" {
		return TeamRun{}, fail("invalid_params", "隔离 Worktree 已合并或清理，请发起新的协作指令。")
	}
	if team.WorktreePath == "" {
		for _, existing := range s.teams {
			if existing.ID != team.ID && existing.ProjectID == team.ProjectID &&
				existing.normalizedMode() != teamModeDeliberate && existing.WorktreePath == "" &&
				(existing.activeRole() != "" || existing.Status == teamStatusPaused) {
				return TeamRun{}, fail("invalid_params", "该项目已有另一条未使用隔离 Worktree 的工程协作在执行，请等它结束或先停止。")
			}
		}
	}
	if err := s.reserveTeamBotsLocked(team); err != nil {
		return TeamRun{}, err
	}
	team.ReworkRound++
	team.Error = ""
	team.Paused = false
	team.Outcome = ""
	team.Conclusion = ""
	team.Status = "implementing"
	s.appendReworkRoundLocked(team, feedback)
	team.UpdatedAt = time.Now().UTC()
	if err := s.save(change{"team", team.ID, *team}); err != nil {
		s.releaseTeamBotsLocked(team)
		return TeamRun{}, err
	}
	if err := s.startTeamPhase(team); err != nil {
		s.finishTeam(team, "failed", ProtocolError(err).Message)
		return s.teamSnapshot(team), s.storageFailure
	}
	return s.teamSnapshot(team), nil
}

// TeamWorktreeAction 合并或丢弃协作隔离 Git worktree。
func (s *Service) TeamWorktreeAction(ctx context.Context, teamID, action string) (TeamRun, error) {
	if action != "merge" && action != "discard" {
		return TeamRun{}, fail("invalid_params", "仅支持 merge 或 discard 操作。")
	}
	s.mu.Lock()
	team := s.teams[teamID]
	if team == nil {
		s.mu.Unlock()
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if team.activeRole() != "" || team.Status == teamStatusPaused {
		s.mu.Unlock()
		return TeamRun{}, fail("busy", "请等协作结束或继续后再处理隔离 Worktree。")
	}
	if team.WorktreePath == "" || team.WorktreeStatus != "active" {
		s.mu.Unlock()
		return TeamRun{}, fail("invalid_params", "该协作没有待处理的隔离 Worktree。")
	}
	proj := s.project(&team.ProjectID)
	if proj == nil {
		s.mu.Unlock()
		return TeamRun{}, fail("not_found", "未找到指定项目。")
	}
	repoDir, wtPath, branch := proj.Path, team.WorktreePath, team.WorktreeBranch
	s.mu.Unlock()

	var err error
	s.repoMu.Lock()
	if action == "merge" {
		err = workspace.MergeTeamWorktree(ctx, repoDir, wtPath, branch)
	} else {
		err = workspace.DiscardTeamWorktree(ctx, repoDir, wtPath, branch)
	}
	s.repoMu.Unlock()
	if err != nil {
		return TeamRun{}, fail("git_error", err.Error())
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if team = s.teams[teamID]; team == nil {
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if action == "merge" {
		team.WorktreeStatus = "merged"
	} else {
		team.WorktreeStatus = "discarded"
	}
	team.UpdatedAt = time.Now().UTC()
	if err := s.save(change{"team", team.ID, *team}); err != nil {
		return TeamRun{}, err
	}
	return s.teamSnapshot(team), nil
}

// reserveTeamBotsLocked 在持有 s.mu 下校验并重新锁定团队所有参战 Bot（用于重试与返工）。
func (s *Service) reserveTeamBotsLocked(team *TeamRun) error {
	seen := map[string]bool{}
	for _, step := range team.Steps {
		if seen[step.ChatID] {
			continue
		}
		state := s.chats[step.ChatID]
		if state == nil || state.chat.Archived || state.chat.BotModelID == "" {
			return fail("not_found", "参战 Bot「"+step.Name+"」已移除或归档。")
		}
		if state.active != nil || (state.teamID != "" && state.teamID != team.ID) {
			return fail("busy", "参战 Bot「"+step.Name+"」正在处理其他任务。")
		}
		if s.modelByID(state.chat.BotModelID) == nil {
			return fail("model_not_configured", "「"+state.chat.Title+"」的模型已移除，请更新设置。")
		}
		seen[step.ChatID] = true
	}
	for id := range seen {
		s.chats[id].teamID = team.ID
	}
	return nil
}

// releaseTeamBotsLocked 在持有 s.mu 下解除当前团队对各参战 Bot 的占用标记。
func (s *Service) releaseTeamBotsLocked(team *TeamRun) {
	for _, step := range team.Steps {
		if bot := s.chats[step.ChatID]; bot != nil && bot.teamID == team.ID {
			bot.teamID = ""
		}
	}
}

func phaseStatusForRole(role string) string {
	switch role {
	case teamInvestigator:
		return "investigating"
	case teamImplementer:
		return "implementing"
	case teamReviewer:
		return "reviewing"
	case teamDeliberator:
		return "deliberating"
	default:
		return "failed"
	}
}

// copyRunUsage 复制任务运行态中的 token 用量，避免快照共享可变指针。
func copyRunUsage(run *runState) *Usage {
	if run == nil || run.result.Usage == nil {
		return nil
	}
	copied := *run.result.Usage
	return &copied
}

// aggregateTeamUsage 汇总各步骤 token 消耗：输入/输出/总 token 与请求轮次相加，上下文占用与窗口取峰值。
func aggregateTeamUsage(steps []TeamStep) *Usage {
	var total Usage
	found := false
	for i := range steps {
		u := steps[i].Usage
		if u == nil {
			continue
		}
		found = true
		total.InputTokens += u.InputTokens
		total.OutputTokens += u.OutputTokens
		total.TotalTokens += u.TotalTokens
		total.Rounds += u.Rounds
		if u.ContextTokens > total.ContextTokens {
			total.ContextTokens = u.ContextTokens
		}
		if u.ContextWindow > total.ContextWindow {
			total.ContextWindow = u.ContextWindow
		}
	}
	if !found {
		return nil
	}
	if total.TotalTokens == 0 {
		total.TotalTokens = total.InputTokens + total.OutputTokens
	}
	total.Source = "mixed"
	total.ContextSource = "peak"
	return &total
}

// teamSnapshot 在持有 s.mu 下结合各步骤最新任务状态、待审批信息与回复摘要生成团队只读视图。
func (s *Service) teamSnapshot(team *TeamRun) TeamRun {
	out := *team
	out.Mode = team.normalizedMode()
	out.Steps = slices.Clone(team.Steps)
	out.Notes = slices.Clone(team.Notes)
	for i, step := range out.Steps {
		if step.ID == "" {
			out.Steps[i].ID = fmt.Sprintf("step-%d", i)
		}
		if step.ModelID == "" {
			if bot := s.chats[step.ChatID]; bot != nil {
				out.Steps[i].ModelID = bot.chat.BotModelID
			}
		}
		run := s.runs[step.TaskID]
		switch {
		case run != nil && run.pendingApproval != nil:
			out.Steps[i].Status = "waiting"
			target := strings.TrimSpace(run.pendingApproval.req.Target)
			if target == "" {
				target = run.pendingApproval.req.Action
			}
			out.Steps[i].WaitingApproval = target
		case run != nil:
			out.Steps[i].Status = run.record.Status
		case step.TaskID != "":
			out.Steps[i].Status = "unavailable"
		case team.activeRole() == "" && team.Status != teamStatusPaused:
			out.Steps[i].Status = "skipped"
		}
		if run != nil {
			if run.assistant != nil && strings.TrimSpace(run.assistant.Text) != "" {
				out.Steps[i].Excerpt = teamExcerpt(run.assistant.Text, 640)
			}
			if len(run.result.Files) > 0 {
				files := make([]string, 0, len(run.result.Files))
				for _, f := range run.result.Files {
					files = append(files, f.Path)
				}
				out.Steps[i].Files = files
			}
			if u := copyRunUsage(run); u != nil {
				out.Steps[i].Usage = u
			}
		}
		if out.Steps[i].Stance != nil {
			st := *out.Steps[i].Stance
			out.Steps[i].Stance = &st
		}
	}
	out.Usage = aggregateTeamUsage(out.Steps)
	return out
}

// teamReferencesChat 判断协作是否引用了指定会话（指挥官、协作人员或任一执行步骤）。
func teamReferencesChat(team *TeamRun, chatID string) bool {
	if team.LeadID == chatID || slices.Contains(team.HelperIDs, chatID) {
		return true
	}
	for _, step := range team.Steps {
		if step.ChatID == chatID {
			return true
		}
	}
	return false
}

// archiveTeamLocked 将协作标记为归档，并在任务记录被删除前保留各步骤的最终摘要与涉及文件。
func (s *Service) archiveTeamLocked(team *TeamRun, at time.Time) {
	team.Archived = true
	team.ArchivedAt = &at
	team.UpdatedAt = at
	for i := range team.Steps {
		run := s.runs[team.Steps[i].TaskID]
		if run == nil {
			continue
		}
		if run.assistant != nil && strings.TrimSpace(run.assistant.Text) != "" {
			team.Steps[i].Excerpt = teamExcerpt(run.assistant.Text, 640)
		}
		if len(run.result.Files) > 0 {
			files := make([]string, 0, len(run.result.Files))
			for _, f := range run.result.Files {
				files = append(files, f.Path)
			}
			team.Steps[i].Files = files
		}
		if u := copyRunUsage(run); u != nil {
			team.Steps[i].Usage = u
		}
	}
	team.Usage = aggregateTeamUsage(team.Steps)
}

// restoreTeams 从 SQLite 恢复团队协作与删除历史，将重启前活动中的团队标记为 interrupted，并归档参与 Bot 已删除的历史协作。
func (s *Service) restoreTeams() error {
	if err := loadEntries(s.db, "deleted_chat", func(_ string, item DeletedChat) error {
		s.deletedChats = append(s.deletedChats, item)
		return nil
	}); err != nil {
		return err
	}
	if err := loadEntries(s.db, "team", func(_ string, team TeamRun) error {
		s.teams[team.ID] = &team
		s.advanceID(team.ID)
		if team.activeRole() != "" {
			team.Status = "interrupted"
			team.Paused = false
			team.UpdatedAt = time.Now().UTC()
			team.Error = "引擎已重启，可查看已有结果或点击单步重试。"
			return s.save(change{"team", team.ID, team})
		}
		return nil
	}); err != nil {
		return err
	}
	return s.archiveOrphanTeams()
}

// archiveOrphanTeams 归档参与 Bot 已被删除的历史协作，并补记这些会话的删除历史（兼容旧版本遗留记录）。
func (s *Service) archiveOrphanTeams() error {
	now := time.Now().UTC()
	known := make(map[string]bool, len(s.deletedChats))
	for _, item := range s.deletedChats {
		known[item.ChatID] = true
	}
	for _, team := range s.teams {
		if team.Archived || team.activeRole() != "" {
			continue
		}
		missing := make([]DeletedChat, 0)
		seen := map[string]bool{}
		consider := func(chatID string) {
			if chatID == "" || s.chats[chatID] != nil || seen[chatID] {
				return
			}
			seen[chatID] = true
			item := DeletedChat{ChatID: chatID, ProjectID: team.ProjectID, Title: "已删除的 Bot"}
			for _, step := range team.Steps {
				if step.ChatID == chatID {
					if step.Name != "" {
						item.Title = step.Name
					}
					item.ModelID = step.ModelID
					break
				}
			}
			missing = append(missing, item)
		}
		consider(team.LeadID)
		for _, id := range team.HelperIDs {
			consider(id)
		}
		for _, step := range team.Steps {
			consider(step.ChatID)
		}
		if len(missing) == 0 {
			continue
		}
		s.archiveTeamLocked(team, now)
		changes := []change{{"team", team.ID, *team}}
		for _, item := range missing {
			if known[item.ChatID] {
				continue
			}
			known[item.ChatID] = true
			s.deletedChats = append(s.deletedChats, item)
			changes = append(changes, change{"deleted_chat", item.ChatID, item})
		}
		if err := s.save(changes...); err != nil {
			return err
		}
	}
	return nil
}
