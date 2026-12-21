package main

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestNotification(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct {
		kind, status string
		ms           int
		show         bool
	}{
		{"task.finished", "completed", 120, false},
		{"task.finished", "completed", 34000, true},
		{"task.finished", "failed", 900, true},
		{"task.finished", "cancelled", 40000, false},
		{"approval.required", "", 0, true},
	} {
		msg, _ := json.Marshal(map[string]any{"at": now, "type": tc.kind, "data": map[string]any{"status": tc.status, "durationMs": tc.ms}})
		if (notification(msg, now) != "") != tc.show || notification(msg, now.Add(time.Hour)) != "" {
			t.Errorf("通知不符 %+v", tc)
		}
	}
	// Bot 审批：带审批 ID 时提醒并带出动作/工具名；无审批 ID 的升级仅作系统记录，不提醒。
	withID, _ := json.Marshal(map[string]any{"at": now, "type": "bot.approval_required", "data": map[string]any{
		"approvalId": "aprv1", "tool": "write_file", "action": "写入本地文件",
	}})
	if msg := notification(withID, now); msg == "" || !strings.Contains(msg, "写入本地文件") {
		t.Errorf("Bot 审批应提醒并包含动作，实际 %q", msg)
	}
	withoutID, _ := json.Marshal(map[string]any{"at": now, "type": "bot.approval_required", "data": map[string]any{
		"tool": "list_dir", "reason": "只读模式拦截",
	}})
	if msg := notification(withoutID, now); msg != "" {
		t.Errorf("无审批 ID 的升级不应提醒，实际 %q", msg)
	}
}
