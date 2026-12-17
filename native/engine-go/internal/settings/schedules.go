// schedules.go 管理按本地时间每日触发的定时任务配置与防重领取状态。
package settings

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"time"
	"xingzhou-agent/native/engine-go/internal/storage"
)

// Schedule 描述一条关联项目、每日定时执行的提示词任务及其最近触发日期。
type Schedule struct {
	ID        string `json:"id"`
	ProjectID string `json:"projectId"`
	Time      string `json:"time"`
	Prompt    string `json:"prompt"`
	Enabled   bool   `json:"enabled"`
	Last      string `json:"last,omitempty"`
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
			for _, old := range saved {
				if old.ID == j.ID {
					jobs[i].Last = old.Last
				}
			}
		}
		result = jobs
	} else {
		jobs = saved
		today := now.Format(time.DateOnly)
		for i, j := range jobs {
			if j.Enabled && j.Time == now.Format("15:04") && j.Last != today {
				jobs[i].Last = today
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
