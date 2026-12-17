package task

import (
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	teamInvestigator = "investigator"
	teamImplementer  = "implementer"
	teamReviewer     = "reviewer"
	maxTeamHelpers   = 3
)

type TeamInput struct {
	ProjectID       string   `json:"projectId"`
	RequestID       string   `json:"requestId"`
	Goal            string   `json:"goal"`
	LeadID          string   `json:"leadId"`
	HelperIDs       []string `json:"helperIds"`
	RequireApproval bool     `json:"requireApproval"`
}

type TeamStep struct {
	ChatID string `json:"chatId"`
	Name   string `json:"name"`
	Role   string `json:"role"`
	TaskID string `json:"taskId,omitempty"`
	Status string `json:"status"`
}

type TeamRun struct {
	TeamInput
	ID        string     `json:"id"`
	Status    string     `json:"status"`
	Steps     []TeamStep `json:"steps"`
	Error     string     `json:"error,omitempty"`
	CreatedAt time.Time  `json:"createdAt"`
	UpdatedAt time.Time  `json:"updatedAt"`
}

func (team *TeamRun) activeRole() string {
	switch team.Status {
	case "investigating":
		return teamInvestigator
	case "implementing":
		return teamImplementer
	case "reviewing":
		return teamReviewer
	default:
		return ""
	}
}

func (s *Service) StartTeam(input TeamInput) (TeamRun, error) {
	input.Goal = strings.TrimSpace(input.Goal)
	if input.Goal == "" || utf8.RuneCountInString(input.Goal) > 6000 ||
		input.RequestID == "" || len(input.RequestID) > 128 ||
		len(input.HelperIDs) == 0 || len(input.HelperIDs) > maxTeamHelpers {
		return TeamRun{}, fail("invalid_params", "请填写最多 6000 字的目标，并选择一至三个助手。")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, existing := range s.teams {
		if existing.RequestID != input.RequestID {
			continue
		}
		if existing.Goal != input.Goal || existing.ProjectID != input.ProjectID ||
			existing.LeadID != input.LeadID || !slices.Equal(existing.HelperIDs, input.HelperIDs) ||
			existing.RequireApproval != input.RequireApproval {
			return TeamRun{}, fail("conflict", "该指令 ID 已用于另一条协作指令。")
		}
		return s.teamSnapshot(existing), nil
	}
	if s.project(&input.ProjectID) == nil {
		return TeamRun{}, fail("not_found", "未找到指定项目。")
	}
	for _, existing := range s.teams {
		if existing.ProjectID == input.ProjectID && existing.activeRole() != "" {
			return TeamRun{}, fail("busy", "该项目已有一条协作指令在执行。")
		}
	}
	if s.active+len(input.HelperIDs) > MaxActiveTasks {
		return TeamRun{}, fail("busy", "执行中的任务较多，请等部分任务完成后再发令。")
	}

	botIDs := append(slices.Clone(input.HelperIDs), input.LeadID)
	var steps []TeamStep
	seen := map[string]bool{}
	for _, id := range botIDs {
		state := s.chats[id]
		if seen[id] || state == nil || state.chat.Archived || state.chat.BotModelID == "" ||
			state.chat.ProjectID == nil || *state.chat.ProjectID != input.ProjectID {
			return TeamRun{}, fail("invalid_params", "主 Bot 和助手须是同一项目下不同的在用 Bot。")
		}
		if state.active != nil || state.teamID != "" {
			return TeamRun{}, fail("busy", "所选 Bot 正在处理任务。")
		}
		model := s.modelByID(state.chat.BotModelID)
		if model == nil {
			return TeamRun{}, fail("model_not_configured", "「"+state.chat.Title+"」的模型已移除，请更新设置。")
		}
		if id != input.LeadID && model.CLIEngineID != "" && !model.CLICanReview {
			return TeamRun{}, fail("invalid_params", "「"+state.chat.Title+"」的 CLI 不能执行只读调查和复核，请将其选为主 Bot。")
		}
		seen[id] = true
		role := teamInvestigator
		if id == input.LeadID {
			role = teamImplementer
		}
		steps = append(steps, TeamStep{ChatID: id, Name: state.chat.Title, Role: role, Status: "queued"})
	}
	reviewer := steps[0]
	reviewer.Role = teamReviewer
	steps = append(steps, reviewer)
	now := time.Now().UTC()
	team := &TeamRun{TeamInput: input, ID: s.id("team"), Status: "investigating",
		Steps: steps, CreatedAt: now, UpdatedAt: now}
	if err := s.save(change{"team", team.ID, *team}); err != nil {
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

func (s *Service) Teams(projectID string) []TeamRun {
	s.mu.Lock()
	defer s.mu.Unlock()
	var matched []*TeamRun
	for _, team := range s.teams {
		if team.ProjectID == projectID {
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

func (s *Service) CancelTeam(id string) (TeamRun, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	team := s.teams[id]
	if team == nil {
		return TeamRun{}, fail("not_found", "未找到协作指令。")
	}
	if team.activeRole() != "" {
		s.finishTeam(team, "cancelled", "")
	}
	return s.teamSnapshot(team), s.storageFailure
}

func (s *Service) teamSnapshot(team *TeamRun) TeamRun {
	out := *team
	out.Steps = slices.Clone(team.Steps)
	for i, step := range out.Steps {
		run := s.runs[step.TaskID]
		switch {
		case run != nil && run.pendingApproval != nil:
			out.Steps[i].Status = "waiting"
		case run != nil:
			out.Steps[i].Status = run.record.Status
		case step.TaskID != "":
			out.Steps[i].Status = "unavailable"
		case team.activeRole() == "":
			out.Steps[i].Status = "skipped"
		}
	}
	return out
}

// 重启时保留证据和任务链接，由用户决定是否发布新的指令。
func (s *Service) restoreTeams() error {
	return loadEntries(s.db, "team", func(_ string, team TeamRun) error {
		s.teams[team.ID] = &team
		s.advanceID(team.ID)
		if team.activeRole() != "" {
			team.Status = "interrupted"
			team.UpdatedAt = time.Now().UTC()
			team.Error = "引擎已重启，可查看已有结果。"
			return s.save(change{"team", team.ID, team})
		}
		return nil
	})
}
