// 任务活动轨迹维护：从 tool.status 事件聚合并更新工具调用步骤、终态结算与耗时恢复。
package task

import (
	"strconv"
	"strings"
)

// trackToolStep 解析单条 tool.status 事件，合并更新对应的运行中工具步骤或追加新步骤。
func (r *runState) trackToolStep(event Event) {
	data, ok := event.Data.(toolData)
	if !ok {
		// SQLite 中恢复的旧事件使用通用 JSON 对象。
		raw, _ := event.Data.(map[string]any)
		data.Name, _ = raw["name"].(string)
		data.Status, _ = raw["status"].(string)
		data.Detail, _ = raw["detail"].(string)
		data.Output, _ = raw["output"].(string)
		if v, ok := raw["added"].(float64); ok {
			data.Added = int(v)
		}
		if v, ok := raw["removed"].(float64); ok {
			data.Removed = int(v)
		}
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
				if event.At.After(step.At) {
					step.DurationMS = event.At.Sub(step.At).Milliseconds()
				}
				if data.Detail != "" {
					step.Detail = data.Detail
				}
				if data.Output != "" {
					step.Output = data.Output
				}
				if data.Added > 0 {
					step.Added = data.Added
				}
				if data.Removed > 0 {
					step.Removed = data.Removed
				}
				return
			}
		}
	case "running":
	default:
		return
	}
	r.result.ToolSteps = append(r.result.ToolSteps, ToolStep{
		ID: strconv.Itoa(event.Seq), Name: data.Name, Status: data.Status, At: event.At,
		Detail: data.Detail, Output: data.Output, Added: data.Added, Removed: data.Removed,
	})
	r.assistant.ToolStepCount = len(r.result.ToolSteps)
}

// settleToolSteps 在任务结束时将残留的 running 工具步骤统一结算为终止状态。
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

// restoreActivity 从持久化事件流重建工具步骤并补算已终结任务的耗时（重启恢复用）。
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
