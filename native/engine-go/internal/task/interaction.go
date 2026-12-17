// 运行中任务交互：处理用户中途插话补充要求（Steer）以及回答 ask_user 交互问题（Answer）。
package task

import (
	"slices"
	"strings"
)

// Steer 加锁向正在运行的任务追加用户补充要求并持久化事件，与任务结束检查互斥以防丢句。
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

// Answer 加锁校验用户对 ask_user 问题的选项回答，并唤醒阻塞等待中的执行协程。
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
