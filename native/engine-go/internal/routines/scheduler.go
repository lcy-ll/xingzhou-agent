// 例行任务调度循环：按 cron 或间隔表达式定时触发目标 Bot 的默认对话，并持久化上次触发时间防重。
package routines

import (
	"context"
	"strconv"
	"strings"
	"time"
)

// BotDispatcher 抽象向指定 Bot 默认对话派发例行提示词的能力；target 携带定时任务的项目、模型、权限与限制配置。
type BotDispatcher interface {
	DispatchBotRoutine(botID, prompt string, target map[string]any) error
}

// Scheduler 周期扫描启用的例行任务，命中调度窗口且未在同周期重复触发时派发给目标 Bot。
type Scheduler struct {
	store    *Store
	dispatch BotDispatcher
}

// NewScheduler 创建绑定 routines.Store 与 Bot 派发器的例行调度器。
func NewScheduler(store *Store, dispatch BotDispatcher) *Scheduler {
	return &Scheduler{store: store, dispatch: dispatch}
}

// Start 在后台协程中每 30 秒检查一次到期例行任务，随 ctx 取消退出。
func (s *Scheduler) Start(ctx context.Context) {
	if s == nil || s.store == nil || s.dispatch == nil {
		return
	}
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		// 启动后立即检查一次，避免重启错过当前分钟窗口。
		s.Tick(time.Now())
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				s.Tick(now)
			}
		}
	}()
}

// Tick 评估所有启用的例行任务并在到期时触发，返回本次实际触发的条数（便于单元测试同步验证）。
func (s *Scheduler) Tick(now time.Time) int {
	if s == nil || s.store == nil || s.dispatch == nil {
		return 0
	}
	list, err := s.store.List()
	if err != nil {
		return 0
	}
	fired := 0
	for _, r := range list {
		if !r.Enabled || strings.TrimSpace(r.Prompt) == "" {
			continue
		}
		kind, _ := r.Target["kind"].(string)
		botID, _ := r.Target["botId"].(string)
		if kind != "bot" || strings.TrimSpace(botID) == "" {
			continue
		}
		lastStr, _ := r.Target["lastTriggeredAt"].(string)
		if !IsDue(r.Schedule, lastStr, now) {
			continue
		}
		// 先记录触发时间，避免同分钟或进程重启重复派发；失败也写入运行历史。
		dispatchErr := s.dispatch.DispatchBotRoutine(botID, r.Prompt, r.Target)
		r = RecordRunAt(r, "schedule", dispatchErr, now)
		// 一次性任务触发后自动停用，不再参与后续调度。
		if strings.HasPrefix(strings.ToLower(strings.TrimSpace(r.Schedule)), "once ") {
			r.Enabled = false
		}
		if dispatchErr == nil {
			fired++
		}
		_, _ = s.store.Upsert(r)
	}
	return fired
}

// IsDue 判断 schedule 在 now 时刻是否到期且未在当前窗口触发过。
// 支持 5 段标准 cron（分 时 日 月 周）、@hourly/@daily/@every <duration> 及 "daily HH:MM"。
func IsDue(schedule, lastTriggeredAt string, now time.Time) bool {
	sched := strings.TrimSpace(schedule)
	if sched == "" {
		return false
	}
	var last time.Time
	hasLast := false
	if strings.TrimSpace(lastTriggeredAt) != "" {
		if parsed, err := time.Parse(time.RFC3339, strings.TrimSpace(lastTriggeredAt)); err == nil {
			last = parsed
			hasLast = true
		}
	}

	lower := strings.ToLower(sched)
	if strings.HasPrefix(lower, "once ") {
		at, err := parseOnceTime(sched)
		if err != nil {
			return false
		}
		if hasLast {
			return false
		}
		// 一次性任务只在设定时间后的 10 分钟窗口内触发，避免长时间离线后补跑。
		return !now.Before(at) && now.Before(at.Add(10*time.Minute))
	}
	if strings.HasPrefix(lower, "@every ") {
		dur, err := time.ParseDuration(strings.TrimSpace(sched[len("@every "):]))
		if err != nil || dur <= 0 {
			return false
		}
		if !hasLast {
			return true
		}
		return !now.Before(last.Add(dur))
	}
	if lower == "@hourly" {
		sched = "0 * * * *"
	} else if lower == "@daily" {
		sched = "0 9 * * *"
	} else if strings.HasPrefix(lower, "daily ") {
		hm := strings.Split(strings.TrimSpace(sched[len("daily "):]), ":")
		if len(hm) == 2 {
			sched = hm[1] + " " + hm[0] + " * * *"
		}
	}

	fields := strings.Fields(sched)
	if len(fields) != 5 {
		return false
	}
	local := now.In(time.Local)
	// 同一分钟内不重复触发。
	if hasLast && last.In(time.Local).Truncate(time.Minute).Equal(local.Truncate(time.Minute)) {
		return false
	}
	return matchCronField(fields[0], local.Minute(), 0, 59) &&
		matchCronField(fields[1], local.Hour(), 0, 23) &&
		matchCronField(fields[2], local.Day(), 1, 31) &&
		matchCronField(fields[3], int(local.Month()), 1, 12) &&
		matchCronField(fields[4], int(local.Weekday()), 0, 7)
}

func matchCronField(expr string, val, minV, maxV int) bool {
	for _, part := range strings.Split(expr, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		step := 1
		if idx := strings.Index(part, "/"); idx >= 0 {
			s, err := strconv.Atoi(part[idx+1:])
			if err != nil || s <= 0 {
				continue
			}
			step = s
			part = part[:idx]
		}
		if part == "*" {
			if (val-minV)%step == 0 {
				return true
			}
			continue
		}
		if idx := strings.Index(part, "-"); idx >= 0 {
			lo, err1 := strconv.Atoi(part[:idx])
			hi, err2 := strconv.Atoi(part[idx+1:])
			if err1 != nil || err2 != nil {
				continue
			}
			if maxV == 7 && val == 0 && (lo == 7 || hi == 7) {
				return true
			}
			if val >= lo && val <= hi && (val-lo)%step == 0 {
				return true
			}
			continue
		}
		num, err := strconv.Atoi(part)
		if err != nil {
			continue
		}
		if maxV == 7 && num == 7 {
			num = 0
		}
		if val == num {
			return true
		}
	}
	return false
}
