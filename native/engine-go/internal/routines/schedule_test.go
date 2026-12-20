package routines

import (
	"strings"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

func TestNormalizeScheduleValidAndInvalid(t *testing.T) {
	valid := map[string]string{
		"0 9 * * 1-5":   "0 9 * * 1-5",
		" */15 * * * *": "*/15 * * * *",
		"@hourly":       "@hourly",
		"@daily":        "@daily",
		"daily 9:5":     "daily 09:05",
		"@every 30m":    "@every 30m",
		"0 9 * * 1,3,5": "0 9 * * 1,3,5",
	}
	for in, want := range valid {
		got, err := NormalizeSchedule(in)
		if err != nil || got != want {
			t.Fatalf("NormalizeSchedule(%q) = %q, %v；期望 %q", in, got, err, want)
		}
	}
	invalid := []string{"", "0 9 * *", "60 9 * * *", "0 25 * * *", "0 9 * * 8", "daily 25:00", "@every nope", "@every 5s", "0 9 1- * *"}
	for _, in := range invalid {
		if _, err := NormalizeSchedule(in); err == nil || !strings.Contains(err.Error(), "调度") {
			t.Fatalf("NormalizeSchedule(%q) 应失败，实际 err=%v", in, err)
		}
	}
}

func TestNextRunsForCronAndInterval(t *testing.T) {
	from := time.Date(2026, 12, 21, 8, 30, 0, 0, time.Local) // 周一
	runs, err := NextRuns("0 9 * * 1-5", from, 3)
	if err != nil {
		t.Fatalf("工作日 NextRuns 失败: %v", err)
	}
	if len(runs) != 3 {
		t.Fatalf("应返回 3 次，实际 %d", len(runs))
	}
	if runs[0].Hour() != 9 || runs[0].Minute() != 0 || runs[0].Weekday() != time.Monday {
		t.Fatalf("首次触发应为周一 09:00: %v", runs[0])
	}
	if runs[1].Weekday() != time.Tuesday || runs[2].Weekday() != time.Wednesday {
		t.Fatalf("工作日后续应为周二、周三: %v %v", runs[1], runs[2])
	}
	weekend, err := NextRuns("0 9 * * 1-5", time.Date(2026, 12, 19, 10, 0, 0, 0, time.Local), 1) // 周六
	if err != nil || weekend[0].Weekday() != time.Monday {
		t.Fatalf("周六之后应跳到周一: %v %v", weekend, err)
	}
	every, err := NextRuns("@every 30m", from, 2)
	if err != nil || !every[0].Equal(from.Add(30*time.Minute)) || !every[1].Equal(from.Add(60*time.Minute)) {
		t.Fatalf("@every 30m 计算异常: %v %v", every, err)
	}
	daily, err := NextRuns("daily 09:00", time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local), 1)
	if err != nil || daily[0].Day() != 22 || daily[0].Hour() != 9 {
		t.Fatalf("daily 09:00 已过应顺延到次日: %v %v", daily, err)
	}
}

func TestUpsertValidationAndRecordRunHistory(t *testing.T) {
	db, store := openTestStore(t)
	defer db.Close()
	if _, err := store.Upsert(Routine{Name: "空指令", Schedule: "0 9 * * *"}); err == nil {
		t.Fatal("缺少执行指令应校验失败")
	}
	if _, err := store.Upsert(Routine{Name: "坏调度", Schedule: "bad", Prompt: "做点事"}); err == nil {
		t.Fatal("非法调度应校验失败")
	}
	r, err := store.Upsert(Routine{
		Name: "巡检", Schedule: "0 9 * * *", Prompt: "巡检项目", Enabled: true,
		Target: map[string]any{"kind": "bot", "botId": "b1", "keepRuns": 2},
	})
	if err != nil {
		t.Fatalf("创建失败: %v", err)
	}
	base := time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC)
	r = RecordRunAt(r, "schedule", nil, base)
	r = RecordRunAt(r, "manual", nil, base.Add(time.Minute))
	r = RecordRunAt(r, "manual", errBoom{}, base.Add(2*time.Minute))
	runs := RoutineRuns(r)
	if len(runs) != 2 {
		t.Fatalf("keepRuns=2 应只保留最近 2 条，实际 %d", len(runs))
	}
	if runs[0].Status != "failed" || runs[0].Trigger != "manual" || runs[1].Status != "triggered" {
		t.Fatalf("运行记录顺序或状态异常: %+v", runs)
	}
	if r.Target["lastStatus"] != "failed" || r.Target["lastError"] == "" {
		t.Fatalf("最近状态应记录失败原因: %+v", r.Target)
	}
	saved, err := store.Upsert(r)
	if err != nil {
		t.Fatalf("保存记录失败: %v", err)
	}
	got, err := store.Get(saved.ID)
	if err != nil || len(RoutineRuns(got)) != 2 || got.Schedule != "0 9 * * *" {
		t.Fatalf("回读记录异常: %+v %v", got, err)
	}
}

type errBoom struct{}

func (errBoom) Error() string { return "Bot 忙" }

func openTestStore(t *testing.T) (*storage.DB, *Store) {
	t.Helper()
	db, err := storage.Open(t.TempDir() + "/profile")
	if err != nil {
		t.Fatal(err)
	}
	return db, NewStore(db)
}
