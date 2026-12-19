// 群聊 AI 狼人杀编排：面向未绑定项目的群聊，按成员数自动配置角色并发牌，按阶段调度各 Bot 的模型轮次，
// 把夜晚行动与内心独白作为私有信息注入单个 Bot 的提示词，公开记录才进入共享上下文，并持久化整局状态供前端轮询与复盘。
package task

import (
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/game/werewolf"
)

const (
	werewolfStatusRunning   = "running"
	werewolfStatusFinished  = "finished"
	werewolfStatusCancelled = "cancelled"
	werewolfStatusFailed    = "failed"

	werewolfSpeechMax = 240
	werewolfLogBudget = 4200
	werewolfMaxLines  = 600
)

// WerewolfSeatView 是前端展示的座位信息（旁观者为上帝视角，直接包含身份）。
type WerewolfSeatView struct {
	Seat      int    `json:"seat"`
	BotID     string `json:"botId"`
	Name      string `json:"name"`
	Role      string `json:"role"`
	RoleLabel string `json:"roleLabel"`
	Alive     bool   `json:"alive"`
}

// WerewolfLine 是对局时间线上的一条记录：旁白、公开事件、行动、发言、投票或内心独白。
type WerewolfLine struct {
	Seq        int       `json:"seq"`
	At         time.Time `json:"at"`
	Day        int       `json:"day"`
	Phase      string    `json:"phase"`
	Kind       string    `json:"kind"` // narration | action | speech | vote | result | thought
	Seat       int       `json:"seat,omitempty"`
	Name       string    `json:"name,omitempty"`
	Role       string    `json:"role,omitempty"`
	Text       string    `json:"text"`
	Target     int       `json:"target,omitempty"`
	TargetName string    `json:"targetName,omitempty"`
	Public     bool      `json:"public"`
	// DurationMS 记录发言或行动轮次的实际用时（毫秒），供界面展示「发言结束，用时 N 秒」。
	DurationMS int64 `json:"durationMs,omitempty"`
}

// WerewolfGameView 是 bot.werewolf.* 返回给前端的对局快照。
type WerewolfGameView struct {
	ID          string             `json:"id"`
	GroupID     string             `json:"groupId"`
	GroupName   string             `json:"groupName"`
	Status      string             `json:"status"` // running | finished | cancelled | failed
	Winner      string             `json:"winner,omitempty"`
	WinnerLabel string             `json:"winnerLabel,omitempty"`
	Day         int                `json:"day"`
	Night       bool               `json:"night"`
	Phase       string             `json:"phase"`
	PhaseLabel  string             `json:"phaseLabel"`
	Seats       []WerewolfSeatView `json:"seats"`
	ActiveSeat  int                `json:"activeSeat,omitempty"`
	Waiting     bool               `json:"waiting"`
	Lines       []WerewolfLine     `json:"lines"`
	Error       string             `json:"error,omitempty"`
	CreatedAt   time.Time          `json:"createdAt"`
	UpdatedAt   time.Time          `json:"updatedAt"`
	FinishedAt  *time.Time         `json:"finishedAt,omitempty"`
}

type werewolfGame struct {
	GroupID       string         `json:"groupId"`
	GroupName     string         `json:"groupName"`
	Status        string         `json:"status"`
	State         werewolf.State `json:"state"`
	Lines         []WerewolfLine `json:"lines"`
	Seq           int            `json:"seq"`
	PendingTaskID string         `json:"pendingTaskId,omitempty"`
	PendingSeat   int            `json:"pendingSeat,omitempty"`
	PendingKind   string         `json:"pendingKind,omitempty"`
	Error         string         `json:"error,omitempty"`
	CreatedAt     time.Time      `json:"createdAt"`
	UpdatedAt     time.Time      `json:"updatedAt"`
	FinishedAt    *time.Time     `json:"finishedAt,omitempty"`
}

// werewolfPhaseLabel 返回当前阶段的展示文案。
func werewolfPhaseLabel(day int, phase werewolf.Phase) string {
	switch phase {
	case werewolf.PhaseNightWolves:
		return fmt.Sprintf("第 %d 夜 · 狼人行动", day)
	case werewolf.PhaseNightSeer:
		return fmt.Sprintf("第 %d 夜 · 预言家查验", day)
	case werewolf.PhaseNightWitch:
		return fmt.Sprintf("第 %d 夜 · 女巫行动", day)
	case werewolf.PhaseSpeech:
		return fmt.Sprintf("第 %d 天 · 依次发言", day)
	case werewolf.PhaseVote:
		return fmt.Sprintf("第 %d 天 · 投票放逐", day)
	case werewolf.PhaseHunter:
		return fmt.Sprintf("第 %d 天 · 猎人开枪", day)
	default:
		return "对局结束"
	}
}

func werewolfWinnerLabel(winner string) string {
	switch winner {
	case "good":
		return "好人阵营胜利"
	case "wolves":
		return "狼人阵营胜利"
	default:
		return ""
	}
}

// phaseLabel 返回整局视图的阶段文案，已结束或已停止时覆盖阶段名。
func (g *werewolfGame) phaseLabel() string {
	switch g.Status {
	case werewolfStatusFinished:
		if label := werewolfWinnerLabel(g.State.Winner); label != "" {
			return "对局结束 · " + label
		}
		return "对局结束"
	case werewolfStatusCancelled:
		return "对局已停止"
	case werewolfStatusFailed:
		return "对局中断"
	}
	return werewolfPhaseLabel(g.State.Day, g.State.Phase)
}

func (g *werewolfGame) appendLine(kind string, seat int, name, role, text string, target int, public bool) {
	now := time.Now().UTC()
	g.Seq++
	line := WerewolfLine{Seq: g.Seq, At: now, Day: g.State.Day, Phase: string(g.State.Phase), Kind: kind,
		Seat: seat, Name: name, Role: role, Text: text, Target: target, Public: public}
	if target > 0 {
		line.TargetName = g.State.NameOf(target)
	}
	g.Lines = append(g.Lines, line)
	if len(g.Lines) > werewolfMaxLines {
		g.Lines = g.Lines[len(g.Lines)-werewolfMaxLines:]
	}
	g.UpdatedAt = now
}

// narration 追加一条系统旁白。
func (g *werewolfGame) narration(text string) {
	g.appendLine("narration", 0, "", "", text, 0, true)
}

// view 生成前端展示快照（旁观者上帝视角包含全部身份与私有行动）。
func (g *werewolfGame) view() WerewolfGameView {
	view := WerewolfGameView{
		ID: g.GroupID, GroupID: g.GroupID, GroupName: g.GroupName, Status: g.Status,
		Winner: g.State.Winner, WinnerLabel: werewolfWinnerLabel(g.State.Winner),
		Day: g.State.Day, Night: g.State.Phase == werewolf.PhaseNightWolves || g.State.Phase == werewolf.PhaseNightSeer || g.State.Phase == werewolf.PhaseNightWitch,
		Phase: string(g.State.Phase), PhaseLabel: g.phaseLabel(), Error: g.Error,
		Waiting: g.PendingTaskID != "", ActiveSeat: g.PendingSeat,
		Lines: append([]WerewolfLine{}, g.Lines...), CreatedAt: g.CreatedAt, UpdatedAt: g.UpdatedAt, FinishedAt: g.FinishedAt,
	}
	if g.Status != werewolfStatusRunning {
		view.Waiting = false
		view.ActiveSeat = 0
	}
	for _, p := range g.State.Seats {
		view.Seats = append(view.Seats, WerewolfSeatView{Seat: p.Seat, BotID: p.BotID, Name: p.Name, Role: string(p.Role), RoleLabel: p.Role.Label(), Alive: p.Alive})
	}
	return view
}

// Werewolf 返回指定群聊最新一局的快照；该群从未开过局时返回 nil。
func (s *Service) Werewolf(groupID string) (*WerewolfGameView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.groups[groupID] == nil {
		return nil, fail("not_found", "未找到指定群聊。")
	}
	g := s.werewolfGames[groupID]
	if g == nil {
		return nil, nil
	}
	view := g.view()
	return &view, nil
}

// StartWerewolf 在未绑定项目的群聊里创建一局新的狼人杀：4–8 名成员按人数自动配置角色并发牌，随后自动推进。
func (s *Service) StartWerewolf(groupID string) (WerewolfGameView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	gs := s.groups[groupID]
	if gs == nil {
		return WerewolfGameView{}, fail("not_found", "未找到指定群聊。")
	}
	if gs.group.ProjectID != nil {
		return WerewolfGameView{}, fail("invalid_params", "狼人杀仅支持未绑定项目的群聊。")
	}
	if g := s.werewolfGames[groupID]; g != nil && g.Status == werewolfStatusRunning {
		return WerewolfGameView{}, fail("busy", "本群已有进行中的狼人杀对局，请先停止或等待结束。")
	}
	if s.runner == nil {
		return WerewolfGameView{}, fail("unsupported", "当前引擎未启用任务执行。")
	}
	members := s.groupMembersLocked(&gs.group)
	seats := make([]werewolf.SeatInput, 0, len(members))
	for _, m := range members {
		bot := s.chats[m.BotID]
		if bot == nil || bot.chat.Archived || bot.chat.BotModelID == "" {
			return WerewolfGameView{}, fail("invalid_params", fmt.Sprintf("成员 Bot「%s」不可用，请先检查成员配置。", m.Name))
		}
		if s.modelByID(bot.chat.BotModelID) == nil {
			return WerewolfGameView{}, fail("model_not_configured", fmt.Sprintf("成员 Bot「%s」的模型已移除或未配置。", m.Name))
		}
		if hidden := s.groupChats[groupID+":"+m.BotID]; hidden != nil && hidden.active != nil {
			return WerewolfGameView{}, fail("busy", fmt.Sprintf("「%s」正在回复群聊，请稍后再开局。", m.Name))
		}
		seats = append(seats, werewolf.SeatInput{BotID: m.BotID, Name: m.Name})
	}
	state, err := werewolf.New(time.Now().UnixNano(), seats)
	if err != nil {
		return WerewolfGameView{}, fail("invalid_params", err.Error())
	}
	now := time.Now().UTC()
	g := &werewolfGame{GroupID: groupID, GroupName: gs.group.Name, Status: werewolfStatusRunning, State: *state, CreatedAt: now, UpdatedAt: now}
	s.werewolfGames[groupID] = g
	g.narration(fmt.Sprintf("%d 名玩家入座，身份已发放：%s。", len(seats), werewolfRoleSummary(state.Seats)))
	g.narration("第 1 夜降临，天黑请闭眼。")
	if err := s.advanceWerewolfLocked(gs, g); err != nil {
		s.abortWerewolfLocked(g, err.Error())
	}
	return g.view(), nil
}

// StopWerewolf 停止进行中的对局：取消挂起的模型任务并把对局标记为已停止。
func (s *Service) StopWerewolf(groupID string) (WerewolfGameView, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	g := s.werewolfGames[groupID]
	if g == nil || g.Status != werewolfStatusRunning {
		return WerewolfGameView{}, fail("not_found", "本群没有进行中的狼人杀对局。")
	}
	taskID := g.PendingTaskID
	now := time.Now().UTC()
	g.Status = werewolfStatusCancelled
	g.PendingTaskID, g.PendingSeat, g.PendingKind = "", 0, ""
	g.FinishedAt = &now
	g.narration("对局已停止。")
	_ = s.save(change{"werewolf_game", g.GroupID, *g})
	if taskID != "" {
		if run := s.runs[taskID]; run != nil && run.chat != nil && run.chat.active == run {
			if s.db != nil {
				run.cancel()
			} else {
				s.finish(run, "cancelled", nil)
			}
		}
	}
	return g.view(), nil
}

func werewolfRoleSummary(seats []werewolf.Player) string {
	counts := map[werewolf.Role]int{}
	order := []werewolf.Role{werewolf.RoleWolf, werewolf.RoleSeer, werewolf.RoleWitch, werewolf.RoleHunter, werewolf.RoleVillager}
	for _, p := range seats {
		counts[p.Role]++
	}
	parts := make([]string, 0, len(order))
	for _, role := range order {
		if counts[role] > 0 {
			parts = append(parts, fmt.Sprintf("%d 名%s", counts[role], role.Label()))
		}
	}
	return strings.Join(parts, "、")
}

// abortWerewolfLocked 把对局标记为中断并记录原因。
func (s *Service) abortWerewolfLocked(g *werewolfGame, message string) {
	if g.Status != werewolfStatusRunning {
		return
	}
	now := time.Now().UTC()
	g.Status = werewolfStatusFailed
	g.Error = message
	g.PendingTaskID, g.PendingSeat, g.PendingKind = "", 0, ""
	g.FinishedAt = &now
	g.narration("对局中断：" + message)
	_ = s.save(change{"werewolf_game", g.GroupID, *g})
}

// finishWerewolfLocked 结束对局并揭晓胜负。
func (s *Service) finishWerewolfLocked(g *werewolfGame, winner string) {
	if g.Status != werewolfStatusRunning {
		return
	}
	now := time.Now().UTC()
	g.Status = werewolfStatusFinished
	g.State.Winner = winner
	g.State.Phase = werewolf.PhaseEnd
	g.FinishedAt = &now
	g.UpdatedAt = now
	label := werewolfWinnerLabel(winner)
	if label == "" {
		label = "对局结束"
	}
	var wolves, good []string
	for _, p := range g.State.Seats {
		item := p.Label() + "（" + p.Role.Label() + "）"
		if p.Role == werewolf.RoleWolf {
			wolves = append(wolves, item)
		} else {
			good = append(good, item)
		}
	}
	reveal := fmt.Sprintf("身份揭晓：狼人 %s；好人 %s。", strings.Join(wolves, "、"), strings.Join(good, "、"))
	g.narration(fmt.Sprintf("游戏结束，%s。%s", label, reveal))
	_ = s.save(change{"werewolf_game", g.GroupID, *g})
}

// advanceWerewolfLocked 推进对局直到遇到需要等待模型回复的阶段；天亮、放逐结算与胜负判定都是同步完成的。
func (s *Service) advanceWerewolfLocked(gs *groupState, g *werewolfGame) error {
	for {
		if g.Status != werewolfStatusRunning {
			return nil
		}
		st := &g.State
		if st.Phase == werewolf.PhaseEnd {
			return nil
		}
		if st.Phase != werewolf.PhaseHunter {
			if winner := st.CheckWinner(); winner != "" {
				s.finishWerewolfLocked(g, winner)
				return nil
			}
		}
		switch st.Phase {
		case werewolf.PhaseNightWolves:
			if actor := st.NextWolfActor(); actor != 0 {
				return s.scheduleWerewolfTurnLocked(gs, g, actor, werewolf.PhaseNightWolves)
			}
			if st.SeerSeat() != 0 {
				st.Phase = werewolf.PhaseNightSeer
				continue
			}
			if st.WitchSeat() != 0 {
				st.Phase = werewolf.PhaseNightWitch
				continue
			}
			s.resolveWerewolfNightLocked(g)
			continue
		case werewolf.PhaseNightSeer:
			if st.SeerSeat() != 0 && !st.SeerChecked {
				return s.scheduleWerewolfTurnLocked(gs, g, st.SeerSeat(), werewolf.PhaseNightSeer)
			}
			if st.WitchSeat() != 0 {
				st.Phase = werewolf.PhaseNightWitch
				continue
			}
			s.resolveWerewolfNightLocked(g)
			continue
		case werewolf.PhaseNightWitch:
			if st.WitchSeat() != 0 && !st.WitchActed {
				return s.scheduleWerewolfTurnLocked(gs, g, st.WitchSeat(), werewolf.PhaseNightWitch)
			}
			s.resolveWerewolfNightLocked(g)
			continue
		case werewolf.PhaseSpeech:
			if actor := st.CurrentSpeaker(); actor != 0 {
				return s.scheduleWerewolfTurnLocked(gs, g, actor, werewolf.PhaseSpeech)
			}
			st.Phase = werewolf.PhaseVote
			st.Votes = nil
			st.LastTally = nil
			g.narration("发言结束，进入投票放逐环节。")
			continue
		case werewolf.PhaseVote:
			if voter := st.NextVoter(); voter != 0 {
				return s.scheduleWerewolfTurnLocked(gs, g, voter, werewolf.PhaseVote)
			}
			res := st.ResolveVotes()
			if len(res.Tally) == 0 {
				g.narration("本轮无人有效投票，无人出局。")
			} else {
				names := make([]string, 0, len(res.Tally))
				for _, item := range res.Tally {
					names = append(names, fmt.Sprintf("%s %d 票", st.NameOf(item.Target), item.Count))
				}
				g.narration("计票结果：" + strings.Join(names, "，") + "。")
			}
			if res.Exiled != 0 {
				if p := st.Player(res.Exiled); p != nil {
					if res.HunterSeat != 0 {
						g.narration(fmt.Sprintf("%s 被投票放逐，翻牌是猎人，可以开枪。", p.Label()))
					} else {
						g.narration(fmt.Sprintf("%s 被投票放逐出局。", p.Label()))
					}
				}
			} else if res.Tied {
				g.narration("平票，本轮无人出局。")
			}
			if res.HunterSeat != 0 {
				st.Phase = werewolf.PhaseHunter
				continue
			}
			if winner := st.CheckWinner(); winner != "" {
				s.finishWerewolfLocked(g, winner)
				return nil
			}
			st.BeginNight()
			g.narration(fmt.Sprintf("第 %d 夜降临，天黑请闭眼。", st.Day))
			continue
		case werewolf.PhaseHunter:
			if st.HunterSeat != 0 {
				return s.scheduleWerewolfTurnLocked(gs, g, st.HunterSeat, werewolf.PhaseHunter)
			}
			if winner := st.CheckWinner(); winner != "" {
				s.finishWerewolfLocked(g, winner)
				return nil
			}
			if st.HunterAfter == "dawn" {
				st.BeginDay()
				g.narration(fmt.Sprintf("第 %d 天，存活玩家按顺序发言。", st.Day))
				continue
			}
			st.BeginNight()
			g.narration(fmt.Sprintf("第 %d 夜降临，天黑请闭眼。", st.Day))
			continue
		default:
			return nil
		}
	}
}

// resolveWerewolfNightLocked 结算夜间行动、公布天亮结果，并按结果进入猎人开枪、白天发言或结束对局。
func (s *Service) resolveWerewolfNightLocked(g *werewolfGame) {
	st := &g.State
	res := st.ResolveNight()
	switch {
	case res.Saved && st.WolfTarget != 0:
		g.narration(fmt.Sprintf("天亮了。女巫使用解药救回了 %s，昨晚是平安夜。", st.NameOf(st.WolfTarget)))
	case len(res.Deaths) == 0:
		g.narration("天亮了。昨晚是平安夜，无人出局。")
	default:
		names := make([]string, 0, len(res.Deaths))
		for _, seat := range res.Deaths {
			names = append(names, st.NameOf(seat))
		}
		g.narration("天亮了。昨晚出局：" + strings.Join(names, "、") + "。")
	}
	if res.HunterSeat != 0 {
		st.Phase = werewolf.PhaseHunter
		g.narration(fmt.Sprintf("%s 是猎人，可以开枪带走一名玩家。", st.NameOf(res.HunterSeat)))
		return
	}
	if winner := st.CheckWinner(); winner != "" {
		s.finishWerewolfLocked(g, winner)
		return
	}
	st.BeginDay()
	g.narration(fmt.Sprintf("第 %d 天，存活玩家按顺序发言。", st.Day))
}

// scheduleWerewolfTurnLocked 为当前待行动座位创建模型任务，复用群聊隐藏会话；同一时刻只等待一位 Bot 回复。
func (s *Service) scheduleWerewolfTurnLocked(gs *groupState, g *werewolfGame, seat int, phase werewolf.Phase) error {
	if g.PendingTaskID != "" {
		return nil
	}
	player := g.State.Player(seat)
	// 猎人被放逐或被刀出局后仍要执行开枪阶段，此时允许已出局的玩家行动；其他阶段只调度存活玩家。
	if player == nil || (!player.Alive && phase != werewolf.PhaseHunter) {
		s.abortWerewolfLocked(g, fmt.Sprintf("待行动的玩家 %d 号不存在或已出局。", seat))
		return nil
	}
	bot := s.chats[player.BotID]
	if bot == nil || bot.chat.Archived || bot.chat.BotModelID == "" {
		s.abortWerewolfLocked(g, fmt.Sprintf("成员 Bot「%s」不可用，对局已中断。", player.Name))
		return nil
	}
	if s.modelByID(bot.chat.BotModelID) == nil {
		s.abortWerewolfLocked(g, fmt.Sprintf("成员 Bot「%s」的模型已移除，对局已中断。", player.Name))
		return nil
	}
	hidden, err := s.ensureGroupChatLocked(gs, bot)
	if err != nil {
		s.abortWerewolfLocked(g, ProtocolError(err).Message)
		return nil
	}
	if hidden.active != nil {
		s.abortWerewolfLocked(g, fmt.Sprintf("「%s」正在回复群聊，狼人杀对局已中断。", player.Name))
		return nil
	}
	prompt := buildWerewolfPrompt(g, seat)
	sent, err := s.sendLockedWithOptions(SendInput{
		ChatID:          hidden.chat.ID,
		ClientMessageID: fmt.Sprintf("werewolf-%s-%d-%d", g.GroupID, g.Seq+1, time.Now().UTC().UnixNano()),
		Text:            prompt,
		Scenario:        "reply",
	}, nil, 0, false)
	if err != nil {
		s.abortWerewolfLocked(g, fmt.Sprintf("无法发起模型任务：%s", ProtocolError(err).Message))
		return nil
	}
	if run := s.runs[sent.Task.ID]; run != nil {
		run.werewolfGroupID = g.GroupID
	}
	g.PendingTaskID = sent.Task.ID
	g.PendingSeat = seat
	g.PendingKind = string(phase)
	g.UpdatedAt = time.Now().UTC()
	return s.save(change{"werewolf_game", g.GroupID, *g})
}

// finishWerewolfRunLocked 在模型轮次结束时结算该 Bot 的动作：解析私有推理与动作、记录时间线，并继续推进对局。
func (s *Service) finishWerewolfRunLocked(run *runState, status string, problem *Error) {
	g := s.werewolfGames[run.werewolfGroupID]
	if g == nil || g.Status != werewolfStatusRunning || g.PendingTaskID != run.record.ID {
		return
	}
	gs := s.groups[g.GroupID]
	if gs == nil {
		return
	}
	seat, phase := g.PendingSeat, werewolf.Phase(g.PendingKind)
	player := g.State.Player(seat)
	name, role := "", ""
	if player != nil {
		name, role = player.Label(), string(player.Role)
	}
	text := ""
	if run.assistant != nil {
		text = run.assistant.Text
	}
	g.PendingTaskID, g.PendingSeat, g.PendingKind = "", 0, ""
	now := time.Now().UTC()
	g.UpdatedAt = now
	if status == "cancelled" {
		g.Status = werewolfStatusCancelled
		g.FinishedAt = &now
		g.narration("对局已停止。")
		_ = s.save(change{"werewolf_game", g.GroupID, *g})
		return
	}
	failed := status != "completed" || problem != nil
	reply := parseWerewolfReply(phase, text)
	if failed {
		reply = defaultWerewolfReply(phase)
	} else if reply.Fallback && phase != werewolf.PhaseSpeech {
		g.narration(fmt.Sprintf("「%s」的回复格式无法解析，按默认动作处理。", name))
	}
	if strings.TrimSpace(reply.Thought) != "" {
		g.appendLine("thought", seat, name, role, clipRunes(strings.TrimSpace(reply.Thought), 300), 0, false)
	}
	if failed {
		g.narration(fmt.Sprintf("「%s」本轮响应异常，按默认动作继续。", name))
	}
	s.applyWerewolfReplyLocked(g, seat, phase, reply)
	if phase == werewolf.PhaseSpeech && run.assistant != nil && run.assistant.DurationMS != nil && len(g.Lines) > 0 {
		last := &g.Lines[len(g.Lines)-1]
		if last.Kind == "speech" && last.Seat == seat {
			last.DurationMS = *run.assistant.DurationMS
		}
	}
	_ = s.save(change{"werewolf_game", g.GroupID, *g})
	if err := s.advanceWerewolfLocked(gs, g); err != nil {
		s.abortWerewolfLocked(g, err.Error())
	}
}

// normalizeWerewolfSpeech 清理发言文本：去掉残留代码围栏并限制长度。
func normalizeWerewolfSpeech(raw string) string {
	text := strings.TrimSpace(raw)
	text = strings.ReplaceAll(text, "```", "")
	text = strings.Trim(text, "「」\"“”")
	text = strings.Join(strings.Fields(strings.ReplaceAll(text, "\n", " ")), " ")
	if utf8.RuneCountInString(text) > werewolfSpeechMax {
		text = clipRunes(text, werewolfSpeechMax)
	}
	return text
}

// applyWerewolfReplyLocked 把解析出的回复应用到当前阶段状态，并把动作或公开发言写入时间线。
func (s *Service) applyWerewolfReplyLocked(g *werewolfGame, seat int, phase werewolf.Phase, reply werewolfReply) {
	st := &g.State
	player := st.Player(seat)
	if player == nil {
		return
	}
	name, role := player.Label(), string(player.Role)
	action := strings.ToLower(strings.TrimSpace(reply.Action))
	switch phase {
	case werewolf.PhaseNightWolves:
		target := reply.Target
		if action != "kill" || target == seat || !st.IsAlive(target) {
			target = 0
		}
		if err := st.ApplyWolfProposal(seat, target); err != nil {
			target = 0
			_ = st.ApplyWolfProposal(seat, 0)
		}
		text := fmt.Sprintf("%s 选择按兵不动（今晚空刀）。", name)
		if target != 0 {
			text = fmt.Sprintf("%s 选择今晚击杀 %s。", name, st.NameOf(target))
		} else if st.WolfTarget != 0 {
			text = fmt.Sprintf("%s 没有异议，同意击杀 %s。", name, st.NameOf(st.WolfTarget))
		}
		g.appendLine("action", seat, name, role, text, target, false)
	case werewolf.PhaseNightSeer:
		target := reply.Target
		if action != "check" || target == seat || !st.IsAlive(target) {
			target = 0
		}
		if err := st.ApplySeerCheck(seat, target); err != nil {
			target = 0
			_ = st.ApplySeerCheck(seat, 0)
		}
		if target != 0 {
			verdict := "好人"
			if st.Player(target).Role == werewolf.RoleWolf {
				verdict = "狼人"
			}
			g.appendLine("action", seat, name, role, fmt.Sprintf("%s 查验 %s：%s。", name, st.NameOf(target), verdict), target, false)
		} else {
			g.appendLine("action", seat, name, role, fmt.Sprintf("%s 今晚没有查验任何人。", name), 0, false)
		}
	case werewolf.PhaseNightWitch:
		target := reply.Target
		if action == "poison" && (target == seat || !st.IsAlive(target)) {
			action, target = "pass", 0
		}
		if action == "save" && (!st.Antidote || st.WolfTarget == 0 || st.WolfTarget == seat) {
			action, target = "pass", 0
		}
		if action != "save" && action != "poison" {
			action, target = "pass", 0
		}
		if err := st.ApplyWitchAction(seat, action, target); err != nil {
			action, target = "pass", 0
			_ = st.ApplyWitchAction(seat, "pass", 0)
		}
		text := fmt.Sprintf("%s 今晚没有用药。", name)
		switch action {
		case "save":
			text = fmt.Sprintf("%s 使用解药救回了 %s。", name, st.NameOf(st.WolfTarget))
		case "poison":
			text = fmt.Sprintf("%s 使用毒药毒杀 %s。", name, st.NameOf(target))
		}
		g.appendLine("action", seat, name, role, text, target, false)
	case werewolf.PhaseSpeech:
		speech := normalizeWerewolfSpeech(reply.Speech)
		if speech == "" {
			speech = "过。"
		}
		st.AdvanceSpeaker()
		g.appendLine("speech", seat, name, role, speech, 0, true)
	case werewolf.PhaseVote:
		target := reply.Target
		if action != "vote" || target == seat || !st.IsAlive(target) {
			target = 0
		}
		if err := st.ApplyVote(seat, target); err != nil {
			target = 0
			_ = st.ApplyVote(seat, 0)
		}
		text := fmt.Sprintf("%s 选择弃票。", name)
		if target != 0 {
			text = fmt.Sprintf("%s 投票给 %s。", name, st.NameOf(target))
		}
		g.appendLine("vote", seat, name, role, text, target, true)
	case werewolf.PhaseHunter:
		target := reply.Target
		if action != "shoot" || target == seat || !st.IsAlive(target) {
			target = 0
		}
		if err := st.ApplyHunterShoot(seat, target); err != nil {
			target = 0
			_ = st.ApplyHunterShoot(seat, 0)
		}
		text := fmt.Sprintf("%s 放弃开枪。", name)
		if target != 0 {
			text = fmt.Sprintf("%s 是猎人，开枪带走了 %s。", name, st.NameOf(target))
		}
		g.appendLine("action", seat, name, role, text, target, true)
	}
}

// defaultWerewolfReply 返回模型响应异常或动作无法解析时的确定性默认动作（不推进他人信息、不误伤）。
func defaultWerewolfReply(phase werewolf.Phase) werewolfReply {
	switch phase {
	case werewolf.PhaseSpeech:
		return werewolfReply{Action: "speak", Speech: "过。", Fallback: true}
	case werewolf.PhaseVote:
		return werewolfReply{Action: "abstain", Fallback: true}
	case werewolf.PhaseNightWolves:
		return werewolfReply{Action: "pass", Fallback: true}
	case werewolf.PhaseNightSeer:
		return werewolfReply{Action: "pass", Fallback: true}
	case werewolf.PhaseNightWitch:
		return werewolfReply{Action: "pass", Fallback: true}
	case werewolf.PhaseHunter:
		return werewolfReply{Action: "pass", Fallback: true}
	default:
		return werewolfReply{Action: "pass", Fallback: true}
	}
}

// restoreWerewolf 从持久化记录恢复各群最新一局；重启时挂起或丢失的任务按确定性默认动作续跑，避免对局永久卡住。
func (s *Service) restoreWerewolf() error {
	if err := loadEntries(s.db, "werewolf_game", func(_ string, g werewolfGame) error {
		copyGame := g
		s.werewolfGames[g.GroupID] = &copyGame
		return nil
	}); err != nil {
		return err
	}
	for _, g := range s.werewolfGames {
		if g.Status != werewolfStatusRunning {
			continue
		}
		gs := s.groups[g.GroupID]
		if gs == nil {
			continue
		}
		if g.PendingTaskID != "" {
			run := s.runs[g.PendingTaskID]
			if run == nil {
				seat, phase := g.PendingSeat, werewolf.Phase(g.PendingKind)
				g.PendingTaskID, g.PendingSeat, g.PendingKind = "", 0, ""
				g.narration("上次运行中断，按默认动作继续。")
				s.applyWerewolfReplyLocked(g, seat, phase, defaultWerewolfReply(phase))
				if err := s.advanceWerewolfLocked(gs, g); err != nil {
					s.abortWerewolfLocked(g, err.Error())
				}
				continue
			}
			run.werewolfGroupID = g.GroupID
			if run.chat == nil {
				run.chat = s.chats[run.record.ChatID]
			}
			s.finishWerewolfRunLocked(run, run.record.Status, run.record.Error)
			continue
		}
		if err := s.advanceWerewolfLocked(gs, g); err != nil {
			s.abortWerewolfLocked(g, err.Error())
		}
	}
	return nil
}
