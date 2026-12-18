package settings

import (
	"os"
	"path/filepath"
	"testing"
	"time"
	"xingzhou-agent/native/engine-go/internal/storage"
)

func TestSchedulesAndStorage(t *testing.T) {
	root := t.TempDir()
	db, err := storage.Open(filepath.Join(root, "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	today := time.Date(2026, 12, 17, 8, 45, 0, 0, time.Local)
	jobs := []Schedule{{ID: "a", Enabled: true, Time: "08:45", Prompt: "查看本周更改"}}
	if _, err := s.Schedules("schedule.save", jobs, today); err != nil {
		t.Fatal(err)
	}
	check := func(now time.Time, n int) {
		t.Helper()
		got, err := s.Schedules("schedule.due", nil, now)
		if err != nil || len(got) != n {
			t.Fatalf("领取任务 %v %v", got, err)
		}
	}
	check(today, 1)
	check(today.Add(30*time.Second), 0)
	check(today.Add(24*time.Hour), 1)
	check(today.Add(49*time.Hour), 0)
	old := time.Now().AddDate(0, 0, -31)
	for _, name := range []string{"workspaces/2026-10-02/chat_1/a.log", "command-logs/expired.log", "cache/item", "command-logs/current.log"} {
		path := filepath.Join(s.ProfileDir(), name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("foo"), 0600); err != nil {
			t.Fatal(err)
		}
		if filepath.Base(path) != "current.log" {
			if err := os.Chtimes(path, old, old); err != nil {
				t.Fatal(err)
			}
		}
	}
	info, err := s.Storage(t.Context(), true)
	if err != nil || info.Workspaces != 3 || info.Logs != 3 || info.Removed != 6 {
		t.Fatalf("清理结果 %+v %v", info, err)
	}
}

func TestScheduleWeekdaysAndName(t *testing.T) {
	now := time.Date(2026, 12, 19, 9, 0, 0, 0, time.Local) // 星期六
	job := Schedule{ID: "r1", Name: "周六巡检", Time: "09:00", Prompt: "巡检", Enabled: true, Weekdays: []int{6}}
	if !scheduleDue(job, "2026-12-19", now) {
		t.Fatal("命中星期六计划应触发")
	}
	job.Weekdays = []int{1}
	if scheduleDue(job, "2026-12-19", now) {
		t.Fatal("仅星期一计划不应在星期六触发")
	}
	job.Weekdays = nil
	job.Enabled = false
	if scheduleDue(job, "2026-12-19", now) {
		t.Fatal("停用计划不应触发")
	}
	job.Enabled = true
	job.Last = "2026-12-19"
	if scheduleDue(job, "2026-12-19", now) {
		t.Fatal("当日已执行计划不应重复触发")
	}
}
