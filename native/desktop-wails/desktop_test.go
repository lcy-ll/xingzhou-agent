package main

import (
	"encoding/json"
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
}
