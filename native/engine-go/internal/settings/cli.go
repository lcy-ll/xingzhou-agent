// cli.go 管理已保存的本地 Agent CLI 引擎配置及其到统一模型列表的映射。
package settings

import (
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"xingzhou-agent/native/engine-go/internal/agentcli"
	"xingzhou-agent/native/engine-go/internal/agents"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

// loadCLI 启动时从数据库恢复已配置的本地 CLI 引擎列表。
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

// CLIEngines 返回当前已配置的本地 Agent CLI 列表副本。
func (s *Store) CLIEngines() []agentcli.Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return append([]agentcli.Config{}, s.clis...)
}

// SaveCLI 新增或按 ID 覆盖保存一个本地 CLI 引擎配置。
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

// RemoveCLI 按 ID 删除一个本地 CLI 引擎配置并返回更新后的列表。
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

// CLIModel 按统一模型 ID（cli:<engineID>:<modelID>）反查对应的 CLI 引擎与模型定义。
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

// CLIAgentModel 按规范 Agent 标识（cli:<引擎ID>）与统一模型 ID 解析已保存的 CLI 引擎与所选模型；
// modelID 为空时取该引擎的首个可用模型。
func (s *Store) CLIAgentModel(agentID, modelID string) (agentcli.Config, agentcli.Model, bool) {
	engineID, ok := agents.CLIEngineID(agentID)
	if !ok {
		return agentcli.Config{}, agentcli.Model{}, false
	}
	modelID = strings.TrimSpace(modelID)
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, cfg := range s.clis {
		if cfg.ID != engineID {
			continue
		}
		for _, m := range cfg.Models {
			if modelID == "" || cfg.ModelID(m.ID) == modelID || m.ID == modelID {
				return cfg, m, true
			}
		}
		return agentcli.Config{}, agentcli.Model{}, false
	}
	return agentcli.Config{}, agentcli.Model{}, false
}

// cliModels 将全部本地 CLI 配置展开为前端与任务调度统一使用的 task.Model 列表。
func cliModels(configs []agentcli.Config) []task.Model {
	var models []task.Model
	for _, cfg := range configs {
		for _, model := range cfg.Models {
			models = append(models, task.Model{
				ID: cfg.ModelID(model.ID), Name: model.Name, Provider: cfg.Name, CLIEngineID: cfg.ID,
				CLICanReview: cfg.SupportsReview(), SupportsReasoning: len(model.Effort) > 0,
				ReasoningLevels: slices.Clone(model.Effort),
			})
		}
	}
	return models
}
