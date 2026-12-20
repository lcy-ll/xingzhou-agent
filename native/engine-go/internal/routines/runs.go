// runs.go 记录例行任务的触发历史与状态，写入 target_json.runs（最多保留 keepRuns 条）。
package routines

import (
	"encoding/json"
	"fmt"
	"time"
)

// RunRecord 描述一次例行任务触发（定时或手动）。
type RunRecord struct {
	ID        string `json:"id"`
	Trigger   string `json:"trigger"` // schedule | manual
	Status    string `json:"status"`  // triggered | failed
	StartedAt string `json:"startedAt"`
	EndedAt   string `json:"endedAt,omitempty"`
	Summary   string `json:"summary,omitempty"`
	Error     string `json:"error,omitempty"`
}

// RoutineRuns 读取例行任务已保存的触发历史（最新在前）。
func RoutineRuns(r Routine) []RunRecord {
	if r.Target == nil {
		return nil
	}
	raw, ok := r.Target["runs"]
	if !ok || raw == nil {
		return nil
	}
	data, err := json.Marshal(raw)
	if err != nil {
		return nil
	}
	var runs []RunRecord
	if json.Unmarshal(data, &runs) != nil {
		return nil
	}
	return runs
}

// RecordRun 使用当前时间记录一次触发结果。
func RecordRun(r Routine, trigger string, dispatchErr error) Routine {
	return RecordRunAt(r, trigger, dispatchErr, time.Now())
}

// RecordRunAt 把一次触发结果写入任务目标信息，更新最近触发时间、状态与错误，并裁剪历史条数。
func RecordRunAt(r Routine, trigger string, dispatchErr error, now time.Time) Routine {
	if r.Target == nil {
		r.Target = map[string]any{}
	}
	now = now.UTC()
	run := RunRecord{
		ID:        fmt.Sprintf("run_%d", now.UnixNano()),
		Trigger:   trigger,
		Status:    "triggered",
		StartedAt: now.Format(time.RFC3339),
		EndedAt:   now.Format(time.RFC3339),
		Summary:   "已派发到 Bot 默认对话",
	}
	if dispatchErr != nil {
		run.Status = "failed"
		run.Error = dispatchErr.Error()
		run.Summary = "派发失败"
	}
	runs := append([]RunRecord{run}, RoutineRuns(r)...)
	keep := 10
	if raw, ok := r.Target["keepRuns"]; ok {
		if v := intValue(raw); v > 0 {
			keep = v
		}
	}
	if keep > MaxKeepRuns {
		keep = MaxKeepRuns
	}
	if len(runs) > keep {
		runs = runs[:keep]
	}
	r.Target["runs"] = runs
	r.Target["lastTriggeredAt"] = run.StartedAt
	r.Target["lastStatus"] = run.Status
	if dispatchErr != nil {
		r.Target["lastError"] = dispatchErr.Error()
	} else {
		delete(r.Target, "lastError")
	}
	return r
}

func intValue(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		i, _ := n.Int64()
		return int(i)
	default:
		return 0
	}
}
