package ipc

import (
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/task"
)

// TestPushEventReliableForControlEvents 验证队列满时过程事件可丢弃、控制类事件不会丢失。
func TestPushEventReliableForControlEvents(t *testing.T) {
	s := New(nil, "core", "test", nil)
	// 先填满队列（容量 1024），模拟主写循环暂时阻塞。
	for i := 0; i < cap(s.extraEvents); i++ {
		s.PushEvent(task.Event{Type: "bot.chat.delta", Data: "x"})
	}
	if got := len(s.extraEvents); got != cap(s.extraEvents) {
		t.Fatalf("队列应已填满，实际 %d", got)
	}
	// 过程事件在队列满时直接丢弃，不阻塞。
	done := make(chan struct{})
	go func() {
		s.PushEvent(task.Event{Type: "bot.chat.delta", Data: "dropped"})
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("过程事件在队列满时不应阻塞")
	}
	if got := len(s.extraEvents); got != cap(s.extraEvents) {
		t.Fatalf("过程事件不应入队，实际队列长度 %d", got)
	}

	// 控制类事件（审批请求）在队列满时阻塞等待，不会静默丢失。
	approval := task.Event{Type: "bot.approval_required", Data: map[string]any{"approvalId": "aprv1"}}
	pushed := make(chan struct{})
	go func() {
		s.PushEvent(approval)
		close(pushed)
	}()
	select {
	case <-pushed:
		t.Fatal("队列满时控制类事件不应被丢弃")
	case <-time.After(50 * time.Millisecond):
	}
	// 消费一个槽位后控制事件应成功入队。
	<-s.extraEvents
	select {
	case <-pushed:
	case <-time.After(time.Second):
		t.Fatal("队列腾出空间后控制类事件应完成入队")
	}
	last := <-s.extraEvents
	// 队列中最后一条应为新入队的审批事件（前面均为 delta）。
	for len(s.extraEvents) > 0 {
		last = <-s.extraEvents
	}
	if last.Type != "bot.approval_required" {
		t.Fatalf("控制类事件应进入队列，最后事件类型 %q", last.Type)
	}

	// 服务关闭后阻塞中的控制类事件应能解除，避免生成协程永久挂起。
	for i := 0; i < cap(s.extraEvents); i++ {
		s.PushEvent(task.Event{Type: "bot.chat.done"})
	}
	unblocked := make(chan struct{})
	go func() {
		s.PushEvent(task.Event{Type: "bot.chat.done"})
		close(unblocked)
	}()
	select {
	case <-unblocked:
		t.Fatal("队列满时控制类事件应阻塞")
	case <-time.After(50 * time.Millisecond):
	}
	s.closeOnce.Do(func() { close(s.closed) })
	select {
	case <-unblocked:
	case <-time.After(time.Second):
		t.Fatal("服务关闭后阻塞的 PushEvent 应解除")
	}
}
