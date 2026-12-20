// 工作流状态机：纯函数实现启动、回报校验、人工门处理、并行排队、打回计数与熔断。
// 引擎不直接触碰数据库或会话，由调用方保存 TaskState 并按返回结果推进。
package workflows

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// 任务状态。
const (
	TaskStatusRunning   = "running"
	TaskStatusNeedsYou  = "needs_you"
	TaskStatusPaused    = "paused"
	TaskStatusDone      = "done"
	TaskStatusFailed    = "failed"
	TaskStatusCancelled = "cancelled"
)

// 轮次状态。
const (
	RoundRunning   = "running"
	RoundNeedsYou  = "needs_you"
	RoundDone      = "done"
	RoundError     = "error"
	RoundCancelled = "cancelled"
)

// 暂停原因。
const (
	PauseMaxRounds   = "max_rounds"
	PauseMaxDuration = "max_duration"
)

var (
	// ErrRoundNotFound 表示找不到指定轮次。
	ErrRoundNotFound = errors.New("未找到对应的步骤轮次")
	// ErrRoundNotActive 表示轮次当前状态不接受该操作（已完成、等待人工处理或已取消）。
	ErrRoundNotActive = errors.New("该步骤轮次当前不接受该操作")
	// ErrSessionMismatch 表示回报来自不属于该轮次的会话。
	ErrSessionMismatch = errors.New("回报会话与该轮次不匹配")
	// ErrUnknownOutcome 表示 outcome 不在步骤定义中。
	ErrUnknownOutcome = errors.New("步骤未定义该 outcome")
	// ErrDocumentRequired 表示 handIn 为 document 时必须提供文档引用。
	ErrDocumentRequired = errors.New("该步骤要求交付文档（document），必须提供 documentRef")
	// ErrSendBackLimit 表示打回次数已达到该箭头的上限。
	ErrSendBackLimit = errors.New("打回次数已达上限")
	// ErrTaskClosed 表示任务已收尾，不再接受操作。
	ErrTaskClosed = errors.New("任务已结束，不再接受操作")
)

// Round 描述某个步骤的一次执行轮次。
type Round struct {
	ID           string   `json:"id"`
	StepID       string   `json:"stepId"`
	Attempt      int      `json:"attempt"`
	Status       string   `json:"status"`
	SessionID    string   `json:"sessionId,omitempty"`
	Outcome      string   `json:"outcome,omitempty"`
	Note         string   `json:"note,omitempty"`
	DocumentRef  string   `json:"documentRef,omitempty"`
	Deliverables []string `json:"deliverables,omitempty"`
	Comment      string   `json:"comment,omitempty"`
	Error        string   `json:"error,omitempty"`
	StartedAt    string   `json:"startedAt"`
	EndedAt      string   `json:"endedAt,omitempty"`
}

// WaitingStep 描述已到达但尚未启动的步骤（并行上限或同步骤仍在执行中）。
type WaitingStep struct {
	StepID      string `json:"stepId"`
	FromRoundID string `json:"fromRoundId"`
	FromStep    string `json:"fromStep"`
	Outcome     string `json:"outcome"`
	Reason      string `json:"reason,omitempty"`
	ArrivedAt   string `json:"arrivedAt"`
}

// TaskNote 描述任务级备注（人工意见、熔断说明等）。
type TaskNote struct {
	At      string `json:"at"`
	RoundID string `json:"roundId,omitempty"`
	StepID  string `json:"stepId,omitempty"`
	Text    string `json:"text"`
}

// TaskState 是一个工作流任务的全部运行状态，序列化后存入 workflow_tasks.state_json。
type TaskState struct {
	Status      string         `json:"status"`
	Rounds      []Round        `json:"rounds"`
	Waiting     []WaitingStep  `json:"waiting"`
	Arrows      map[string]int `json:"arrows"`
	Notes       []TaskNote     `json:"notes"`
	TotalRounds int            `json:"totalRounds"`
	PauseReason string         `json:"pauseReason,omitempty"`
	StartedAt   string         `json:"startedAt"`
	EndedAt     string         `json:"endedAt,omitempty"`
}

// ReportInput 是步骤会话通过 report_step 提交的结果。
type ReportInput struct {
	RoundID      string
	SessionID    string
	Outcome      string
	Note         string
	DocumentRef  string
	Deliverables []string
}

// GateInput 是用户处理人工步骤（input / review）或结束协作步骤时给出的结果。
type GateInput struct {
	RoundID string
	Outcome string
	Note    string
	Comment string
}

func nowString(now time.Time) string { return now.UTC().Format(time.RFC3339) }

// StartTask 创建初始状态并启动入口步骤。
func StartTask(def *Definition, now time.Time) (*TaskState, error) {
	if def == nil {
		return nil, invalidf("定义为空")
	}
	if err := NormalizeDefinition(def); err != nil {
		return nil, err
	}
	st := &TaskState{
		Status:    TaskStatusRunning,
		Arrows:    map[string]int{},
		StartedAt: nowString(now),
	}
	entry := def.Steps[0]
	if err := launchStep(st, def, entry.ID, "", "", now); err != nil {
		return nil, err
	}
	refreshStatus(st, now)
	return st, nil
}

// launchStep 为指定步骤新建一个轮次；人工步骤直接进入 needs_you，其余进入 running。
func launchStep(st *TaskState, def *Definition, stepID, fromRound, fromStep string, now time.Time) error {
	step := def.StepByID(stepID)
	if step == nil {
		return fmt.Errorf("步骤 %q 不存在于定义中", stepID)
	}
	attempt := 1
	for i := range st.Rounds {
		if st.Rounds[i].StepID == stepID {
			attempt++
		}
	}
	st.TotalRounds++
	round := Round{
		ID:        "r" + strconv.Itoa(st.TotalRounds) + "_" + stepID,
		StepID:    stepID,
		Attempt:   attempt,
		Status:    RoundRunning,
		StartedAt: nowString(now),
	}
	if step.NeedsHuman() {
		round.Status = RoundNeedsYou
	}
	st.Rounds = append(st.Rounds, round)
	return nil
}

// drainWaiting 在容量允许且步骤空闲时按到达顺序启动等待中的步骤。
func drainWaiting(st *TaskState, def *Definition, now time.Time) {
	if len(st.Waiting) == 0 {
		return
	}
	for {
		if st.PauseReason != "" {
			return
		}
		progressed := false
		next := st.Waiting[:0]
		for _, w := range st.Waiting {
			step := def.StepByID(w.StepID)
			if step == nil {
				continue
			}
			if activeRoundForStep(st, w.StepID) != nil {
				w.Reason = "step_active"
				next = append(next, w)
				continue
			}
			if !step.NeedsHuman() && runningCount(st) >= def.Limits.MaxParallel {
				w.Reason = "max_parallel"
				next = append(next, w)
				continue
			}
			if err := checkLimitsBeforeLaunch(st, def, now); err != nil {
				w.Reason = st.PauseReason
				next = append(next, w)
				continue
			}
			if err := launchStep(st, def, w.StepID, w.FromRoundID, w.FromStep, now); err != nil {
				w.Reason = "invalid_step"
				next = append(next, w)
				continue
			}
			progressed = true
		}
		// 保留尚未启动的等待项，避免切片底层复用造成别名。
		remaining := append([]WaitingStep(nil), next...)
		st.Waiting = remaining
		if !progressed {
			return
		}
	}
}

// checkLimitsBeforeLaunch 检查轮次与时长熔断；触发时设置暂停原因并返回错误。
func checkLimitsBeforeLaunch(st *TaskState, def *Definition, now time.Time) error {
	if st.TotalRounds >= def.Limits.MaxRounds {
		pauseTask(st, def, PauseMaxRounds, fmt.Sprintf("已达到最大轮次上限 %d，任务暂停", def.Limits.MaxRounds), now)
		return ErrTaskClosed
	}
	if st.StartedAt != "" {
		if start, err := time.Parse(time.RFC3339, st.StartedAt); err == nil {
			limit := time.Duration(def.Limits.MaxDurationMinutes) * time.Minute
			if now.Sub(start) > limit {
				pauseTask(st, def, PauseMaxDuration, fmt.Sprintf("已超过最长运行时长 %d 分钟，任务暂停", def.Limits.MaxDurationMinutes), now)
				return ErrTaskClosed
			}
		}
	}
	return nil
}

func pauseTask(st *TaskState, def *Definition, reason, note string, now time.Time) {
	if st.PauseReason == "" {
		st.PauseReason = reason
		st.Status = TaskStatusPaused
		st.Notes = append(st.Notes, TaskNote{At: nowString(now), Text: note})
	}
}

func runningCount(st *TaskState) int {
	n := 0
	for i := range st.Rounds {
		if st.Rounds[i].Status == RoundRunning {
			n++
		}
	}
	return n
}

// activeRoundForStep 返回某步骤当前处于 running 或 needs_you 的轮次。
func activeRoundForStep(st *TaskState, stepID string) *Round {
	for i := range st.Rounds {
		r := &st.Rounds[i]
		if r.StepID == stepID && (r.Status == RoundRunning || r.Status == RoundNeedsYou) {
			return r
		}
	}
	return nil
}

// RoundByID 按轮次 id 查找轮次。
func (st *TaskState) RoundByID(id string) *Round {
	for i := range st.Rounds {
		if st.Rounds[i].ID == id {
			return &st.Rounds[i]
		}
	}
	return nil
}

// ActiveRoundBySession 按会话 id 查找正在等待回报的轮次（仅 running 状态）。
func (st *TaskState) ActiveRoundBySession(sessionID string) *Round {
	for i := range st.Rounds {
		r := &st.Rounds[i]
		if r.Status == RoundRunning && r.SessionID == sessionID {
			return r
		}
	}
	return nil
}

// ActiveRoundByStep 返回某步骤当前活跃轮次的副本，供界面展示。
func (st *TaskState) ActiveRoundByStep(stepID string) *Round {
	r := activeRoundForStep(st, stepID)
	if r == nil {
		return nil
	}
	cp := *r
	return &cp
}

// AttachSession 把运行时会话绑定到指定轮次；只允许绑定仍在 running 的轮次。
func AttachSession(st *TaskState, roundID, sessionID string) error {
	r := st.RoundByID(roundID)
	if r == nil {
		return ErrRoundNotFound
	}
	if r.Status != RoundRunning {
		return ErrRoundNotActive
	}
	r.SessionID = sessionID
	return nil
}

// Report 校验并提交步骤会话的回报，随后按 outcome 推进。
func Report(st *TaskState, def *Definition, in ReportInput, now time.Time) error {
	if err := ensureOpen(st); err != nil {
		return err
	}
	round := resolveRound(st, in.RoundID, in.SessionID)
	if round == nil {
		return ErrRoundNotFound
	}
	if round.Status == RoundNeedsYou {
		return fmt.Errorf("%w：步骤 %q 正在等待人工处理，需由用户给出结果", ErrRoundNotActive, round.StepID)
	}
	if round.Status != RoundRunning {
		return fmt.Errorf("%w：轮次状态为 %s", ErrRoundNotActive, round.Status)
	}
	if in.SessionID != "" && round.SessionID != "" && in.SessionID != round.SessionID {
		return fmt.Errorf("%w：轮次绑定 %s，回报来自 %s", ErrSessionMismatch, round.SessionID, in.SessionID)
	}
	step := def.StepByID(round.StepID)
	if step == nil {
		return fmt.Errorf("步骤 %q 不存在于定义中", round.StepID)
	}
	outcome := step.OutcomeByName(in.Outcome)
	if outcome == nil {
		names := make([]string, 0, len(step.Outcomes))
		for _, oc := range step.Outcomes {
			names = append(names, oc.Name)
		}
		return fmt.Errorf("%w：%q，可选：%s", ErrUnknownOutcome, in.Outcome, strings.Join(names, " / "))
	}
	if step.HandIn == HandInDocument && strings.TrimSpace(in.DocumentRef) == "" {
		return ErrDocumentRequired
	}
	if err := checkSendBack(st, def, step, outcome); err != nil {
		return err
	}
	return finishRound(st, def, round, outcome, in.Note, in.DocumentRef, in.Deliverables, "", now)
}

// ResolveGate 由用户处理人工步骤（input / review），或结束一个 collab 协作轮次。
func ResolveGate(st *TaskState, def *Definition, in GateInput, now time.Time) error {
	if err := ensureOpen(st); err != nil {
		return err
	}
	round := st.RoundByID(in.RoundID)
	if round == nil {
		return ErrRoundNotFound
	}
	step := def.StepByID(round.StepID)
	if step == nil {
		return fmt.Errorf("步骤 %q 不存在于定义中", round.StepID)
	}
	switch {
	case round.Status == RoundNeedsYou && step.NeedsHuman():
	case round.Status == RoundRunning && step.Mode == ModeCollab:
	default:
		return fmt.Errorf("%w：步骤 %q 模式为 %s、状态为 %s，不接受人工处理", ErrRoundNotActive, round.StepID, step.Mode, round.Status)
	}
	outcome := step.OutcomeByName(in.Outcome)
	if outcome == nil {
		names := make([]string, 0, len(step.Outcomes))
		for _, oc := range step.Outcomes {
			names = append(names, oc.Name)
		}
		return fmt.Errorf("%w：%q，可选：%s", ErrUnknownOutcome, in.Outcome, strings.Join(names, " / "))
	}
	if err := checkSendBack(st, def, step, outcome); err != nil {
		return err
	}
	return finishRound(st, def, round, outcome, in.Note, round.DocumentRef, round.Deliverables, in.Comment, now)
}

// checkSendBack 校验打回类箭头（目标步骤下标小于等于当前步骤）是否超过次数上限。
func checkSendBack(st *TaskState, def *Definition, step *Step, outcome *Outcome) error {
	fromIdx := def.StepIndex(step.ID)
	for _, to := range outcome.To {
		if to == EndTarget {
			continue
		}
		toIdx := def.StepIndex(to)
		if toIdx > fromIdx {
			continue
		}
		key := ArrowKey(step.ID, outcome.Name, to)
		if st.Arrows[key]+1 > outcome.Limit {
			return fmt.Errorf("%w：步骤 %q 的 outcome %q 回到 %q 已达到上限 %d 次", ErrSendBackLimit, step.ID, outcome.Name, to, outcome.Limit)
		}
	}
	return nil
}

// finishRound 把轮次置为完成并推进到 outcome 指向的步骤。
func finishRound(st *TaskState, def *Definition, round *Round, outcome *Outcome, note, docRef string, deliverables []string, comment string, now time.Time) error {
	step := def.StepByID(round.StepID)
	fromIdx := def.StepIndex(step.ID)
	for _, to := range outcome.To {
		if to == EndTarget {
			continue
		}
		if def.StepIndex(to) <= fromIdx {
			st.Arrows[ArrowKey(step.ID, outcome.Name, to)]++
		}
	}

	round.Status = RoundDone
	round.Outcome = outcome.Name
	if strings.TrimSpace(note) != "" {
		round.Note = strings.TrimSpace(note)
	}
	if strings.TrimSpace(docRef) != "" {
		round.DocumentRef = strings.TrimSpace(docRef)
	}
	if len(deliverables) > 0 {
		round.Deliverables = append([]string(nil), deliverables...)
	}
	if strings.TrimSpace(comment) != "" {
		round.Comment = strings.TrimSpace(comment)
	}
	round.EndedAt = nowString(now)

	if st.PauseReason != "" {
		// 已暂停：后续步骤全部记入等待队列，等用户恢复后继续。
		queueTargets(st, def, round, outcome, now, "paused")
		refreshStatus(st, now)
		return nil
	}

	for i, to := range outcome.To {
		if to == EndTarget {
			continue
		}
		if activeRoundForStep(st, to) != nil {
			st.Waiting = append(st.Waiting, WaitingStep{
				StepID: to, FromRoundID: round.ID, FromStep: round.StepID, Outcome: outcome.Name,
				Reason: "step_active", ArrivedAt: nowString(now),
			})
			continue
		}
		target := def.StepByID(to)
		if target != nil && !target.NeedsHuman() && runningCount(st) >= def.Limits.MaxParallel {
			st.Waiting = append(st.Waiting, WaitingStep{
				StepID: to, FromRoundID: round.ID, FromStep: round.StepID, Outcome: outcome.Name,
				Reason: "max_parallel", ArrivedAt: nowString(now),
			})
			continue
		}
		if err := checkLimitsBeforeLaunch(st, def, now); err != nil {
			// 只把尚未启动的剩余目标入队，避免已启动的前序目标在恢复后被重复执行。
			queueTargetsSlice(st, round, outcome, outcome.To[i:], now, st.PauseReason)
			refreshStatus(st, now)
			return nil
		}
		if err := launchStep(st, def, to, round.ID, round.StepID, now); err != nil {
			return err
		}
	}
	drainWaiting(st, def, now)
	refreshStatus(st, now)
	return nil
}

func queueTargets(st *TaskState, def *Definition, round *Round, outcome *Outcome, now time.Time, reason string) {
	queueTargetsSlice(st, round, outcome, outcome.To, now, reason)
}

func queueTargetsSlice(st *TaskState, round *Round, outcome *Outcome, targets []string, now time.Time, reason string) {
	for _, to := range targets {
		if to == EndTarget {
			continue
		}
		st.Waiting = append(st.Waiting, WaitingStep{
			StepID: to, FromRoundID: round.ID, FromStep: round.StepID, Outcome: outcome.Name,
			Reason: reason, ArrivedAt: nowString(now),
		})
	}
}

// FailRound 将会话执行失败的轮次标记为 error 并继续尝试启动等待中的步骤。
func FailRound(st *TaskState, def *Definition, roundID, message string, now time.Time) error {
	round := st.RoundByID(roundID)
	if round == nil {
		return ErrRoundNotFound
	}
	if round.Status != RoundRunning {
		return ErrRoundNotActive
	}
	round.Status = RoundError
	round.Error = strings.TrimSpace(message)
	round.EndedAt = nowString(now)
	st.Notes = append(st.Notes, TaskNote{At: nowString(now), RoundID: round.ID, StepID: round.StepID, Text: "步骤执行失败：" + round.Error})
	drainWaiting(st, def, now)
	refreshStatus(st, now)
	return nil
}

// CancelTask 取消任务：活跃轮次全部标记 cancelled，等待队列清空。
func CancelTask(st *TaskState, now time.Time) {
	for i := range st.Rounds {
		r := &st.Rounds[i]
		if r.Status == RoundRunning || r.Status == RoundNeedsYou {
			r.Status = RoundCancelled
			r.EndedAt = nowString(now)
		}
	}
	st.Waiting = nil
	st.Status = TaskStatusCancelled
	st.EndedAt = nowString(now)
}

// ResumeTask 解除熔断暂停并继续启动等待队列；用户可先调高限额再调用。
func ResumeTask(st *TaskState, def *Definition, now time.Time) error {
	if st.Status != TaskStatusPaused {
		return nil
	}
	if st.PauseReason == PauseMaxRounds && st.TotalRounds >= def.Limits.MaxRounds {
		return fmt.Errorf("%w：轮次已达上限 %d，需要先调高 limits.maxRounds", ErrTaskClosed, def.Limits.MaxRounds)
	}
	if st.PauseReason == PauseMaxDuration && st.StartedAt != "" {
		if start, err := time.Parse(time.RFC3339, st.StartedAt); err == nil {
			if now.Sub(start) > time.Duration(def.Limits.MaxDurationMinutes)*time.Minute {
				return fmt.Errorf("%w：运行时长已达上限 %d 分钟，需要先调高 limits.maxDurationMinutes", ErrTaskClosed, def.Limits.MaxDurationMinutes)
			}
		}
	}
	st.PauseReason = ""
	st.Status = TaskStatusRunning
	drainWaiting(st, def, now)
	refreshStatus(st, now)
	return nil
}

// AddNote 追加一条任务级备注。
func AddNote(st *TaskState, note TaskNote) {
	if strings.TrimSpace(note.Text) == "" {
		return
	}
	st.Notes = append(st.Notes, note)
}

// refreshStatus 根据轮次与等待队列重算任务状态。
func refreshStatus(st *TaskState, now time.Time) {
	if st.Status == TaskStatusCancelled || st.Status == TaskStatusDone {
		return
	}
	if st.Status == TaskStatusPaused {
		return
	}
	hasRunning := false
	hasNeedsYou := false
	hasError := false
	for i := range st.Rounds {
		switch st.Rounds[i].Status {
		case RoundRunning:
			hasRunning = true
		case RoundNeedsYou:
			hasNeedsYou = true
		case RoundError:
			hasError = true
		}
	}
	switch {
	case hasNeedsYou:
		st.Status = TaskStatusNeedsYou
	case hasRunning:
		st.Status = TaskStatusRunning
	case len(st.Waiting) > 0:
		st.Status = TaskStatusPaused
	default:
		if hasError {
			st.Status = TaskStatusFailed
		} else {
			st.Status = TaskStatusDone
		}
		st.EndedAt = nowString(now)
	}
}

func ensureOpen(st *TaskState) error {
	if st.Status == TaskStatusCancelled || st.Status == TaskStatusDone || st.Status == TaskStatusFailed {
		return ErrTaskClosed
	}
	return nil
}

// resolveRound 优先按轮次 id 查找，否则按会话 id 匹配当前活跃轮次。
func resolveRound(st *TaskState, roundID, sessionID string) *Round {
	if roundID != "" {
		return st.RoundByID(roundID)
	}
	if sessionID != "" {
		return st.ActiveRoundBySession(sessionID)
	}
	return nil
}
