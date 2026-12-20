// schedule.go 例行调度表达式校验与下一次触发时间计算（纯函数，供保存校验与前端预览共用）。
package routines

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// ErrInvalidSchedule 表示调度表达式无法解析或不合法。
var ErrInvalidSchedule = errors.New("调度表达式不合法")

// NormalizeSchedule 规范化调度表达式并做语法与范围校验。
func NormalizeSchedule(schedule string) (string, error) {
	sched := strings.TrimSpace(schedule)
	if sched == "" {
		return "", fmt.Errorf("%w：请填写调度频率", ErrInvalidSchedule)
	}
	lower := strings.ToLower(sched)
	if strings.HasPrefix(lower, "once ") {
		at, err := parseOnceTime(sched)
		if err != nil {
			return "", fmt.Errorf("%w：once 后需要 YYYY-MM-DD HH:MM", ErrInvalidSchedule)
		}
		return "once " + at.Format("2006-01-02 15:04"), nil
	}
	if strings.HasPrefix(lower, "@every ") {
		raw := strings.TrimSpace(sched[len("@every "):])
		dur, err := time.ParseDuration(raw)
		if err != nil || dur <= 0 {
			return "", fmt.Errorf("%w：@every 后需要正时长，例如 @every 30m", ErrInvalidSchedule)
		}
		if dur < 30*time.Second {
			return "", fmt.Errorf("%w：间隔不能短于 30 秒", ErrInvalidSchedule)
		}
		return "@every " + raw, nil
	}
	if lower == "@hourly" || lower == "@daily" {
		return lower, nil
	}
	if strings.HasPrefix(lower, "daily ") {
		hm := strings.Split(strings.TrimSpace(sched[len("daily "):]), ":")
		if len(hm) != 2 {
			return "", fmt.Errorf("%w：daily 后需要 HH:MM", ErrInvalidSchedule)
		}
		hour, err1 := strconv.Atoi(hm[0])
		minute, err2 := strconv.Atoi(hm[1])
		if err1 != nil || err2 != nil || hour < 0 || hour > 23 || minute < 0 || minute > 59 {
			return "", fmt.Errorf("%w：时间必须在 00:00–23:59 之间", ErrInvalidSchedule)
		}
		return fmt.Sprintf("daily %02d:%02d", hour, minute), nil
	}
	fields := strings.Fields(sched)
	if len(fields) != 5 {
		return "", fmt.Errorf("%w：标准 cron 需要 5 段（分 时 日 月 周）", ErrInvalidSchedule)
	}
	ranges := [][2]int{{0, 59}, {0, 23}, {1, 31}, {1, 12}, {0, 7}}
	for i, field := range fields {
		if err := validateCronField(field, ranges[i][0], ranges[i][1]); err != nil {
			return "", fmt.Errorf("%w：第 %d 段 %q %v", ErrInvalidSchedule, i+1, field, err)
		}
	}
	return strings.Join(fields, " "), nil
}

func validateCronField(expr string, minV, maxV int) error {
	if strings.TrimSpace(expr) == "" {
		return errors.New("不能为空")
	}
	for _, part := range strings.Split(expr, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			return errors.New("存在空项")
		}
		step := 1
		if idx := strings.Index(part, "/"); idx >= 0 {
			s, err := strconv.Atoi(part[idx+1:])
			if err != nil || s <= 0 {
				return errors.New("步长不合法")
			}
			step = s
			part = part[:idx]
		}
		_ = step
		if part == "*" {
			continue
		}
		if idx := strings.Index(part, "-"); idx >= 0 {
			lo, err1 := strconv.Atoi(part[:idx])
			hi, err2 := strconv.Atoi(part[idx+1:])
			if err1 != nil || err2 != nil {
				return errors.New("范围不合法")
			}
			if lo < minV || hi > maxV || lo > hi {
				return fmt.Errorf("超出范围 %d-%d", minV, maxV)
			}
			continue
		}
		num, err := strconv.Atoi(part)
		if err != nil {
			return errors.New("不是数字")
		}
		if num < minV || num > maxV {
			return fmt.Errorf("超出范围 %d-%d", minV, maxV)
		}
	}
	return nil
}

// parseOnceTime 解析一次性任务的本地时间（YYYY-MM-DD HH:MM）。
func parseOnceTime(schedule string) (time.Time, error) {
	raw := strings.TrimSpace(schedule)
	if len(raw) < 5 || !strings.EqualFold(raw[:5], "once ") {
		return time.Time{}, ErrInvalidSchedule
	}
	return time.ParseInLocation("2006-01-02 15:04", strings.TrimSpace(raw[5:]), time.Local)
}

// NextRuns 从 from 之后开始计算接下来 count 次触发时间；无法匹配时返回错误。
func NextRuns(schedule string, from time.Time, count int) ([]time.Time, error) {
	sched, err := NormalizeSchedule(schedule)
	if err != nil {
		return nil, err
	}
	if count <= 0 {
		count = 1
	}
	if count > 10 {
		count = 10
	}
	if from.IsZero() {
		from = time.Now()
	}
	lower := strings.ToLower(sched)
	if strings.HasPrefix(lower, "once ") {
		at, err := parseOnceTime(sched)
		if err != nil {
			return nil, ErrInvalidSchedule
		}
		// 一次性时间已过时返回空列表：任务不会再触发，但不算表达式错误。
		if at.After(from) {
			return []time.Time{at}, nil
		}
		return []time.Time{}, nil
	}
	if strings.HasPrefix(lower, "@every ") {
		dur, _ := time.ParseDuration(strings.TrimSpace(sched[len("@every "):]))
		out := make([]time.Time, 0, count)
		cur := from
		for i := 0; i < count; i++ {
			cur = cur.Add(dur)
			out = append(out, cur)
		}
		return out, nil
	}
	cron := sched
	switch {
	case lower == "@hourly":
		cron = "0 * * * *"
	case lower == "@daily":
		cron = "0 9 * * *"
	case strings.HasPrefix(lower, "daily "):
		hm := strings.Split(strings.TrimSpace(sched[len("daily "):]), ":")
		cron = hm[1] + " " + hm[0] + " * * *"
	}
	fields := strings.Fields(cron)
	if len(fields) != 5 {
		return nil, ErrInvalidSchedule
	}
	out := make([]time.Time, 0, count)
	cur := from.In(time.Local).Truncate(time.Minute).Add(time.Minute)
	limit := cur.Add(370 * 24 * time.Hour)
	for len(out) < count && !cur.After(limit) {
		if matchCronField(fields[0], cur.Minute(), 0, 59) &&
			matchCronField(fields[1], cur.Hour(), 0, 23) &&
			matchCronField(fields[2], cur.Day(), 1, 31) &&
			matchCronField(fields[3], int(cur.Month()), 1, 12) &&
			matchCronField(fields[4], int(cur.Weekday()), 0, 7) {
			out = append(out, cur)
		}
		cur = cur.Add(time.Minute)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w：未来一年内没有匹配的触发时间", ErrInvalidSchedule)
	}
	return out, nil
}
