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
		target map[string]any
	}
}

func (d *recordingDispatcher) DispatchBotRoutine(botID, prompt string, target map[string]any) error {
	d.calls = append(d.calls, struct {
		botID  string
		prompt string
		target map[string]any
	}{botID: botID, prompt: prompt, target: target})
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

// 一次性任务：到点触发一次后自动停用，不再重复触发。
func TestSchedulerOnceRoutineFiresOnceAndDisables(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	store := NewStore(db)
	saved, err := store.Upsert(Routine{
		Name:     "一次性发布提醒",
		Schedule: "once 2026-12-22 09:00",
		Target: map[string]any{
			"kind":       "bot",
			"botId":      "bot_demo_1",
			"permission": "read",
		},
		Prompt:  "提醒发布",
		Enabled: true,
	})
	if err != nil {
		t.Fatalf("Upsert 失败: %v", err)
	}
	if saved.Schedule != "once 2026-12-22 09:00" {
		t.Fatalf("once 表达式应被规范化，实际 %q", saved.Schedule)
	}

	disp := &recordingDispatcher{}
	sched := NewScheduler(store, disp)
	if n := sched.Tick(time.Date(2026, 12, 22, 8, 59, 0, 0, time.Local)); n != 0 {
		t.Fatalf("未到点不应触发: fired=%d", n)
	}
	if n := sched.Tick(time.Date(2026, 12, 22, 9, 0, 5, 0, time.Local)); n != 1 || len(disp.calls) != 1 {
		t.Fatalf("到点应触发一次: fired=%d calls=%d", n, len(disp.calls))
	}
	if disp.calls[0].target["permission"] != "read" {
		t.Fatalf("派发应携带任务配置 target: %+v", disp.calls[0].target)
	}
	got, err := store.Get(saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Enabled {
		t.Fatalf("一次性任务触发后应自动停用")
	}
	if n := sched.Tick(time.Date(2026, 12, 22, 9, 5, 0, 0, time.Local)); n != 0 {
		t.Fatalf("停用后不应再次触发: fired=%d", n)
	}
}

// 一次性任务表达式校验与接下来触发时间计算。
func TestOnceScheduleNormalizeAndNextRuns(t *testing.T) {
	norm, err := NormalizeSchedule("once 2026-12-22 9:05")
	if err != nil || norm != "once 2026-12-22 09:05" {
		t.Fatalf("once 规范化异常: %q, %v", norm, err)
	}
	if _, err := NormalizeSchedule("once 2026-13-40 99:99"); err == nil {
		t.Fatalf("非法 once 时间应报错")
	}
	from := time.Date(2026, 12, 21, 10, 0, 0, 0, time.Local)
	runs, err := NextRuns("once 2026-12-22 09:00", from, 3)
	if err != nil || len(runs) != 1 || runs[0].Hour() != 9 || runs[0].Day() != 22 {
		t.Fatalf("once NextRuns 异常: %v, %v", runs, err)
	}
	past, err := NextRuns("once 2026-12-20 09:00", from, 3)
	if err != nil || len(past) != 0 {
		t.Fatalf("已过的一次性时间应返回空列表: %v, %v", past, err)
	}
}

// 定时任务运行配置的解析、规范化与写回。
func TestRoutineOptionsNormalize(t *testing.T) {
	target := map[string]any{
		"kind":             "bot",
		"botId":            "b1",
		"projectPath":      " /tmp/proj ",
		"permission":       "workspace",
		"network":          false,
		"extraReadDirs":    []any{"/a", " /b ", "/a", ""},
		"timeLimitMinutes": float64(60),
		"allowSubSessions": false,
		"keepRuns":         float64(500),
		"sessionMode":      "inherit",
	}
	opts, err := NormalizeOptions(ParseOptions(target))
	if err != nil {
		t.Fatalf("规范化失败: %v", err)
	}
	if opts.ProjectPath != "/tmp/proj" || opts.Permission != "workspace" || opts.Network || opts.AllowSubSessions {
		t.Fatalf("解析结果不符: %+v", opts)
	}
	if len(opts.ExtraReadDirs) != 2 || opts.ExtraReadDirs[0] != "/a" || opts.ExtraReadDirs[1] != "/b" {
		t.Fatalf("额外可读文件夹应去空去重: %+v", opts.ExtraReadDirs)
	}
	if opts.KeepRuns != MaxKeepRuns || opts.TimeLimitMinutes != 60 || opts.SessionMode != "inherit" {
		t.Fatalf("上限或默认值不符: %+v", opts)
	}
	WriteOptions(target, opts)
	if target["projectPath"] != "/tmp/proj" || target["permission"] != "workspace" || target["keepRuns"] != MaxKeepRuns {
		t.Fatalf("写回 target 异常: %+v", target)
	}
	if _, err := NormalizeOptions(Options{Permission: "admin"}); err == nil {
		t.Fatalf("非法权限应报错")
	}
	if _, err := NormalizeOptions(Options{TimeLimitMinutes: 9999}); err == nil {
		t.Fatalf("超限时间限制应报错")
	}
	// 旧任务未设置网络/子会话/超时字段时保持旧行为（网络与子会话开启、不限制时长）。
	legacy := ParseOptions(map[string]any{"kind": "bot", "botId": "b1"})
	if !legacy.Network || !legacy.AllowSubSessions || legacy.TimeLimitMinutes != 0 || legacy.Permission != "" {
		t.Fatalf("旧任务默认值应保持兼容: %+v", legacy)
	}
	// 「无项目」与具体项目路径互斥；无项目并允许无人值守操作浏览器时可完整写回。
	both, err := NormalizeOptions(ParseOptions(map[string]any{"projectPath": "/tmp/proj", "projectNone": true}))
	if err != nil || both.ProjectPath != "/tmp/proj" || both.ProjectNone {
		t.Fatalf("指定项目路径时应以路径为准并清除无项目标记: %+v, %v", both, err)
	}
	noneTarget := map[string]any{"projectNone": true, "unattendedBrowser": true}
	noneOpts, err := NormalizeOptions(ParseOptions(noneTarget))
	if err != nil || !noneOpts.ProjectNone || !noneOpts.UnattendedBrowser || noneOpts.ProjectPath != "" {
		t.Fatalf("无项目配置解析异常: %+v, %v", noneOpts, err)
	}
	WriteOptions(noneTarget, noneOpts)
	if noneTarget["projectNone"] != true || noneTarget["unattendedBrowser"] != true {
		t.Fatalf("无项目与浏览器授权应写回 target: %+v", noneTarget)
	}
	if _, exists := noneTarget["projectPath"]; exists {
		t.Fatalf("无项目时不应写入 projectPath: %+v", noneTarget)
	}
	clearedTarget := map[string]any{"projectPath": "/tmp/proj", "projectNone": true, "unattendedBrowser": true}
	clearedOpts, _ := NormalizeOptions(ParseOptions(clearedTarget))
	WriteOptions(clearedTarget, clearedOpts)
	if _, exists := clearedTarget["projectNone"]; exists {
		t.Fatalf("有项目路径时应移除无项目标记: %+v", clearedTarget)
	}
}
