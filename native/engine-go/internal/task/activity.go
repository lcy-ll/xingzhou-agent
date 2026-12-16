package task

import (
	"strconv"
	"strings"
)

func (r *runState) trackToolStep(event Event) {
	data, ok := event.Data.(toolData)
	if !ok {
		// SQLite 中恢复的旧事件使用通用 JSON 对象。
		raw, _ := event.Data.(map[string]any)
		data.Name, _ = raw["name"].(string)
		data.Status, _ = raw["status"].(string)
		data.Detail, _ = raw["detail"].(string)
	}
	if data.Name == "" {
		return
	}
	switch data.Status {
	case "completed", "failed":
		for i := len(r.result.ToolSteps) - 1; i >= 0; i-- {
			step := &r.result.ToolSteps[i]
			if step.Name == data.Name && step.Status == "running" {
				step.Status = data.Status
				return
			}
		}
	case "running":
	default:
		return
	}
	r.result.ToolSteps = append(r.result.ToolSteps, ToolStep{
		ID: strconv.Itoa(event.Seq), Name: data.Name, Status: data.Status, At: event.At, Detail: data.Detail,
	})
	r.assistant.ToolStepCount = len(r.result.ToolSteps)
}

func (r *runState) settleToolSteps(status string) {
	for i := range r.result.ToolSteps {
		step := &r.result.ToolSteps[i]
		if step.Status != "running" {
			continue
		}
		switch status {
		case "cancelled", "interrupted", "failed":
			step.Status = status
		default:
			step.Status = "interrupted"
		}
	}
	r.assistant.ToolStepCount = len(r.result.ToolSteps)
}

func (r *runState) restoreActivity() {
	if r.result.ToolSteps == nil {
		for _, event := range r.events {
			if event.Type == "tool.status" {
				r.trackToolStep(event)
			}
		}
	}
	if r.record.Status == "running" || r.record.Status == "queued" {
		return
	}
	r.settleToolSteps(r.record.Status)
	// 分支历史里的结算事件是在复制时创建的，不用它计算原任务时长。
	if r.assistant.DurationMS != nil || r.record.Status == "interrupted" || strings.HasPrefix(r.clientMessageID, "fork-") {
		return
	}
	for _, event := range r.events {
		if event.Type == "task.finished" && !event.At.Before(r.record.CreatedAt) {
			duration := event.At.Sub(r.record.CreatedAt).Milliseconds()
			r.assistant.DurationMS = &duration
			break
		}
	}
}
