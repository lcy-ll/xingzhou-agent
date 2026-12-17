// 失败任务续跑与原稿恢复：管理输入框原稿结构校验、失败/中断任务草稿提取与多轮重试血缘追踪。
package task

import (
	"encoding/json"
	"strings"

	"xingzhou-agent/native/engine-go/internal/workspace"
)

// DraftReference 表示输入框中附带的单个文件或目录引用项。
type DraftReference struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Kind string `json:"kind"`
}

// DraftContext 保存输入框附带的引用列表、目标说明、引文与只读计划开关。
type DraftContext struct {
	References []DraftReference `json:"references"`
	Goal       string           `json:"goal"`
	Quote      string           `json:"quote"`
	PlanOnly   bool             `json:"planOnly"`
}

// ComposerDraft 保存用户发送时的原始输入文本与上下文配置，供失败后还原输入框。
type ComposerDraft struct {
	Text    string       `json:"text"`
	Context DraftContext `json:"context"`
}

// RetryDraft 封装返回给前端用于“编辑后继续/重试”的完整历史输入草稿。
type RetryDraft struct {
	TaskID   string         `json:"taskId"`
	Project  *string        `json:"projectId"`
	Text     string         `json:"text"`
	Images   []Image        `json:"images"`
	Draft    *ComposerDraft `json:"draft,omitempty"`
	PlanOnly bool           `json:"planOnly"`
	Scenario string         `json:"scenario,omitempty"`
}

// RecoveryRun 向执行器传递前序失败任务已产生的文件、命令与工具副作用，避免重复执行。
type RecoveryRun struct {
	ID       string
	Tracked  bool
	Files    []FileResult
	Commands []workspace.CommandResult
	Steps    []ToolStep
}

// EffectKind 返回任务副作用追踪记录在存储中的 kind 键前缀。
func EffectKind(taskID string) string { return "effect/" + taskID }

// validateComposerDraft 校验原稿序列化体积上限（4 倍单消息上限）及文件引用字段合法性。
func validateComposerDraft(draft *ComposerDraft) error {
	if draft == nil {
		return nil
	}
	data, err := json.Marshal(draft)
	if err != nil || len(data) > 4*MaxTextBytes || len(draft.Context.References) > 64 {
		return fail("invalid_params", "原稿或文件引用超过可保存的大小。")
	}
	for _, ref := range draft.Context.References {
		if ref.Path == "" || strings.ContainsRune(ref.Path, 0) || (ref.Kind != "file" && ref.Kind != "directory") {
			return fail("invalid_params", "原稿中有无效的文件引用。")
		}
	}
	return nil
}

// retrySource 在持有 s.mu 下校验目标任务属于当前会话且处于失败、中断或取消状态。
func (s *Service) retrySource(chat *chatState, id string) (*runState, error) {
	run := s.runs[id]
	if chat == nil || run == nil || run.chat != chat {
		return nil, fail("not_found", "未找到当前对话中要继续的任务。")
	}
	switch run.record.Status {
	case "failed", "interrupted", "cancelled":
		return run, nil
	default:
		return nil, fail("invalid_params", "只有失败、停止或中断的任务可以继续。")
	}
}

// GetRetryDraft 加锁获取可续跑任务的原始文本、图片与原稿草稿供前端回填。
func (s *Service) GetRetryDraft(chatID, taskID string) (RetryDraft, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	run, err := s.retrySource(s.chats[chatID], taskID)
	if err != nil {
		return RetryDraft{}, err
	}
	return RetryDraft{
		TaskID: taskID, Project: run.record.ProjectID, Text: run.user.Text,
		Images: append([]Image{}, run.user.Images...), Draft: run.draft, PlanOnly: run.planOnly, Scenario: run.scenario,
	}, nil
}

// sameRetryProject 比较两个可空项目 ID 指针是否指向同一项目。
func sameRetryProject(a, b *string) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}

// latestRetry 沿会话消息链追踪指定失败任务家族的最后一次重试 ID，避免丢弃中间尝试记录。
func (s *Service) latestRetry(source *runState) string {
	latest := source.record.ID
	family := map[string]bool{latest: true}
	for _, message := range source.chat.messages {
		if message.Role != "user" {
			continue
		}
		run := s.runs[message.TaskID]
		if run != nil && family[run.retryTaskID] {
			family[run.record.ID] = true
			latest = run.record.ID
		}
	}
	return latest
}

// retryHistory 逆向收集当前重试链上所有前序任务的产物与命令历史，供执行器做断点恢复。
func (s *Service) retryHistory(run *runState) []RecoveryRun {
	var history []RecoveryRun
	for id := run.retryTaskID; id != ""; {
		previous := s.runs[id]
		if previous == nil || previous.chat != run.chat {
			break
		}
		history = append(history, RecoveryRun{
			ID: id, Tracked: previous.effectsTracked,
			Files: previous.result.Files, Commands: previous.result.Commands,
			Steps: previous.result.ToolSteps,
		})
		id = previous.retryTaskID
	}
	return history
}
