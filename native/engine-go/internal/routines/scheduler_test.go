package routines

import (
	"path/filepath"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

type recordingDispatcher struct {
	calls []struct {
		botID  string
		prompt string
	}
}

func (d *recordingDispatcher) DispatchBotRoutine(botID, prompt string) error {
	d.calls = append(d.calls, struct {
		botID  string
		prompt string
	}{botID: botID, prompt: prompt})
	return nil
}

// 5) 例行任务指向 Bot 的触发记录与防重复触发验证。
func TestSchedulerTriggersBotRoutineAndRecordsLastTriggeredAt(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	store := NewStore(db)
	saved, err := store.Upsert(Routine{
		Name:     "工作日晨检",
		Schedule: "0 9 * * *",
		Target: map[string]any{
			"kind":  "bot",
			"botId": "bot_demo_1",
		},
		Prompt:  "汇总昨日代码变更",
		Enabled: true,
	})
	if err != nil {
		t.Fatalf("Upsert 失败: %v", err)
	}

	disp := &recordingDispatcher{}
	sched := NewScheduler(store, disp)

	// 未到点（08:59）不应触发
	notDue := time.Date(2026, 12, 21, 8, 59, 0, 0, time.Local)
	if n := sched.Tick(notDue); n != 0 || len(disp.calls) != 0 {
		t.Fatalf("未到点不应触发: fired=%d calls=%d", n, len(disp.calls))
	}

	// 到点（09:00）应触发 1 次并写入 lastTriggeredAt
	due := time.Date(2026, 12, 21, 9, 0, 10, 0, time.Local)
	if n := sched.Tick(due); n != 1 || len(disp.calls) != 1 {
		t.Fatalf("到点应触发 1 次: fired=%d calls=%d", n, len(disp.calls))
	}
	if disp.calls[0].botID != "bot_demo_1" || disp.calls[0].prompt != "汇总昨日代码变更" {
		t.Fatalf("触发参数不符: %+v", disp.calls[0])
	}

	// 同一分钟再次 Tick（09:00:40）不得重复触发
	sameMinute := time.Date(2026, 12, 21, 9, 0, 40, 0, time.Local)
	if n := sched.Tick(sameMinute); n != 0 || len(disp.calls) != 1 {
		t.Fatalf("同分钟不应重复触发: fired=%d calls=%d", n, len(disp.calls))
	}

	// 验证持久化记录中包含 lastTriggeredAt 与 lastStatus=triggered
	list, err := store.List()
	if err != nil || len(list) != 1 || list[0].ID != saved.ID {
		t.Fatalf("List 异常: err=%v list=%+v", err, list)
	}
	if got, _ := list[0].Target["lastTriggeredAt"].(string); got == "" {
		t.Fatalf("未持久化 lastTriggeredAt: %+v", list[0].Target)
	}
	if st, _ := list[0].Target["lastStatus"].(string); st != "triggered" {
		t.Fatalf("预期 lastStatus=triggered，实际: %q", st)
	}
}
