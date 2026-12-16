package task

import (
	"encoding/json"
	"strings"

	"xingzhou-agent/native/engine-go/internal/workspace"
)

type DraftReference struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Kind string `json:"kind"`
}

type DraftContext struct {
	References []DraftReference `json:"references"`
	Goal       string           `json:"goal"`
	Quote      string           `json:"quote"`
	PlanOnly   bool             `json:"planOnly"`
}

type ComposerDraft struct {
	Text    string       `json:"text"`
	Context DraftContext `json:"context"`
}

type RetryDraft struct {
	TaskID   string         `json:"taskId"`
	Project  *string        `json:"projectId"`
	Text     string         `json:"text"`
	Images   []Image        `json:"images"`
	Draft    *ComposerDraft `json:"draft,omitempty"`
	PlanOnly bool           `json:"planOnly"`
	Scenario string         `json:"scenario,omitempty"`
}

type RecoveryRun struct {
	ID       string
	Tracked  bool
	Files    []FileResult
	Commands []workspace.CommandResult
	Steps    []ToolStep
}

func EffectKind(taskID string) string { return "effect/" + taskID }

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

func sameRetryProject(a, b *string) bool {
	return a == nil && b == nil || a != nil && b != nil && *a == *b
}

// 从最早一轮再次重试时，也接续后来已经执行过的尝试。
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
