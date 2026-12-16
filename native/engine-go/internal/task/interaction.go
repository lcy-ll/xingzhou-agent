package task

import (
	"slices"
	"strings"
)

// 在结束检查与接收插话之间共用任务锁，避免显示接收成功后丢掉最后一句。
func (s *Service) Steer(id, text string) (Message, error) {
	text = strings.TrimSpace(text)
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.runs[id]
	if r == nil || r.chat.active != r || r.closing || r.record.Status != "running" || s.db == nil {
		return Message{}, fail("task_inactive", "任务已结束或尚未开始，请直接发送。")
	}
	if text == "" || len(text)+len(r.user.Text)+20 > MaxTextBytes {
		return Message{}, fail("invalid_params", "补充要求为空或过长。")
	}
	r.steering = append(r.steering, text)
	r.user.Text += "\n\n补充要求\n" + text
	err := s.appendEvent(r, "task.steered", map[string]string{"text": text}, change{"message", r.user.ID, *r.user})
	return *r.user, err
}

func (s *Service) Answer(id, question string, values []string) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.runs[id]
	if r == nil || r.pendingApproval == nil || r.pendingApproval.req.ID != question || r.pendingApproval.req.Tool != "ask_user" {
		return nil, fail("not_found", "问题已失效。")
	}
	p := r.pendingApproval
	if len(values) > 1 && !p.req.Multiple {
		return nil, fail("invalid_params", "请选择一项。")
	}
	for _, v := range values {
		if !slices.Contains(p.req.Options, v) {
			return nil, fail("invalid_params", "选项无效。")
		}
	}
	answer := strings.Join(values, "、")
	if answer == "" {
		answer = "用户跳过此问题"
	}
	r.pendingApproval = nil
	p.ch <- answer
	return map[string]bool{"ok": true}, nil
}
