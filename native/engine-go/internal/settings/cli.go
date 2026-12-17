package settings

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"xingzhou-agent/native/engine-go/internal/agentcli"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

func (s *Store) loadCLI() error {
	raw, err := s.db.Read("config", "cli")
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return json.Unmarshal(raw, &s.clis)
}

func (s *Store) CLIEngines() []agentcli.Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]agentcli.Config{}, s.clis...)
}

func (s *Store) SaveCLI(cfg agentcli.Config) (agentcli.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	configs := slices.Clone(s.clis)
	if i := slices.IndexFunc(configs, func(c agentcli.Config) bool { return c.ID == cfg.ID }); i >= 0 {
		configs[i] = cfg
	} else {
		configs = append(configs, cfg)
	}
	value, err := json.Marshal(configs)
	if err == nil {
		err = s.db.Save(storage.Entry{Kind: "config", Key: "cli", Value: value})
	}
	if err != nil {
		return cfg, problem("storage_error", "无法保存本地 CLI。")
	}
	s.clis = configs
	return cfg, nil
}

func (s *Store) RemoveCLI(id string) ([]agentcli.Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	idx := slices.IndexFunc(s.clis, func(c agentcli.Config) bool { return c.ID == id })
	if idx < 0 {
		return nil, problem("not_found", "未找到要移除的本地 CLI。")
	}
	configs := append(slices.Clone(s.clis[:idx]), s.clis[idx+1:]...)
	value, err := json.Marshal(configs)
	if err == nil {
		err = s.db.Save(storage.Entry{Kind: "config", Key: "cli", Value: value})
	}
	if err != nil {
		return nil, problem("storage_error", "无法更新本地 CLI 列表。")
	}
	s.clis = configs
	return append([]agentcli.Config{}, s.clis...), nil
}

func (s *Store) CLIModel(id string) (agentcli.Config, agentcli.Model, bool) {
	key, ok := strings.CutPrefix(id, "cli:")
	if !ok {
		return agentcli.Config{}, agentcli.Model{}, false
	}
	engineID, modelID, _ := strings.Cut(key, ":")
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, cfg := range s.clis {
		if cfg.ID != engineID {
			continue
		}
		for _, m := range cfg.Models {
			if m.ID == modelID {
				return cfg, m, true
			}
		}
	}
	return agentcli.Config{}, agentcli.Model{}, false
}

func cliModels(configs []agentcli.Config) []task.Model {
	var models []task.Model
	for _, cfg := range configs {
		for _, model := range cfg.Models {
			models = append(models, task.Model{
				ID: cfg.ModelID(model.ID), Name: model.Name, CLIEngineID: cfg.ID,
				CLICanReview: cfg.SupportsReview(), SupportsReasoning: len(model.Effort) > 0,
				ReasoningLevels: slices.Clone(model.Effort),
			})
		}
	}
	return models
}
