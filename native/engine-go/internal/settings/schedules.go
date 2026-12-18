// schedules.go 管理按本地时间每日触发的定时任务配置与防重领取状态。
package settings

import (
	"database/sql"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"time"
	"xingzhou-agent/native/engine-go/internal/storage"
)

// Schedule 描述一条关联项目、按周几与本地时间触发的 Routine 提示词任务及最近触发记录。
type Schedule struct {
	ID        string `json:"id"`
	Name      string `json:"name,omitempty"`
	ProjectID string `json:"projectId"`
	Time      string `json:"time"`
	Prompt    string `json:"prompt"`
	Enabled   bool   `json:"enabled"`
	// Weekdays 为触发星期（0=周日 … 6=周六）；为空表示每天触发。
	Weekdays []int  `json:"weekdays,omitempty"`
	Last     string `json:"last,omitempty"`
	LastAt   string `json:"lastAt,omitempty"`
}

// schedules 从持久化存储读取当前保存的定时任务列表。
func (s *Store) schedules() ([]Schedule, error) {
	jobs := []Schedule{}
	raw, err := s.db.Read("config", "schedules")
	if errors.Is(err, sql.ErrNoRows) {
		return jobs, nil
	}
	if err != nil {
		return nil, err
	}
	err = json.Unmarshal(raw, &jobs)
	return jobs, err
}

// 每日按本地时间触发一次。先记领取日期，避免重连时重复执行。
func (s *Store) Schedules(action string, jobs []Schedule, now time.Time) ([]Schedule, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	saved, err := s.schedules()
	if err != nil || action == "schedule.list" {
		return saved, err
	}
	var result []Schedule
	if action == "schedule.save" {
		for i, j := range jobs {
			if _, err := time.Parse("15:04", j.Time); err != nil || strings.TrimSpace(j.Prompt) == "" {
				return nil, problem("invalid_params", "请设置执行时间并填写任务内容。")
			}
			if len(j.Weekdays) > 0 {
				seen := make(map[int]bool, len(j.Weekdays))
				normalized := make([]int, 0, len(j.Weekdays))
				for _, day := range j.Weekdays {
					if day < 0 || day > 6 {
						return nil, problem("invalid_params", "Routine 的重复星期必须在周日到周六之间。")
					}
					if !seen[day] {
						seen[day] = true
						normalized = append(normalized, day)
					}
				}
				sort.Ints(normalized)
				jobs[i].Weekdays = normalized
			} else {
				jobs[i].Weekdays = nil
			}
			for _, old := range saved {
				if old.ID == j.ID {
					jobs[i].Last = old.Last
					jobs[i].LastAt = old.LastAt
				}
			}
		}
		result = jobs
	} else {
		jobs = saved
		today := now.Format(time.DateOnly)
		for i, j := range jobs {
			if scheduleDue(j, today, now) {
				jobs[i].Last = today
				jobs[i].LastAt = now.Format(time.RFC3339)
				result = append(result, jobs[i])
			}
		}
		if len(result) == 0 {
			return []Schedule{}, nil
		}
	}
	raw, err := json.Marshal(jobs)
	if err == nil {
		err = s.db.Save(storage.Entry{Kind: "config", Key: "schedules", Value: raw})
	}
	return result, err
}

// scheduleDue 判断给定时刻是否命中 Routine：启用、时间一致、星期匹配且当日尚未执行。
func scheduleDue(job Schedule, today string, now time.Time) bool {
	if !job.Enabled || job.Last == today || job.Time != now.Format("15:04") {
		return false
	}
	if len(job.Weekdays) == 0 {
		return true
	}
	weekday := int(now.Weekday())
	for _, day := range job.Weekdays {
		if day == weekday {
			return true
		}
	}
	return false
}
