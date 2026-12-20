// workflow.go 管理工作流全局设置：功能开关、并行步骤上限、默认步骤智能体与 Auto 候选池。
package settings

import (
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"xingzhou-agent/native/engine-go/internal/storage"
)

// CustomModelTier 描述用户为模型自定义的能力档位，供 Auto 选择模型时参考。
type CustomModelTier struct {
	Model string `json:"model"`
	Tier  string `json:"tier"` // fast | balanced | strong
}

// WorkflowPrefs 是设置 › 工作流 的持久化配置。
type WorkflowPrefs struct {
	Enabled          bool              `json:"enabled"`
	SuggestInChat    bool              `json:"suggestInChat"`
	MaxWorkingSteps  int               `json:"maxWorkingSteps"`
	DefaultStepMode  string            `json:"defaultStepMode"` // session | pinned
	DefaultStepModel string            `json:"defaultStepModel"`
	AutoPool         []string          `json:"autoPool"`
	CustomModels     []CustomModelTier `json:"customModels"`
}

// DefaultWorkflowPrefs 返回未配置时的默认值：启用工作流、同时最多 6 步、步骤默认跟随发起会话。
func DefaultWorkflowPrefs() WorkflowPrefs {
	return WorkflowPrefs{
		Enabled:         true,
		SuggestInChat:   true,
		MaxWorkingSteps: 6,
		DefaultStepMode: "session",
		AutoPool:        []string{},
		CustomModels:    []CustomModelTier{},
	}
}

// Workflow 读取工作流全局设置；没有保存记录时返回默认值。
func (s *Store) Workflow() (WorkflowPrefs, error) {
	prefs := DefaultWorkflowPrefs()
	raw, err := s.db.Read("config", "workflow")
	if errors.Is(err, sql.ErrNoRows) {
		return prefs, nil
	}
	if err != nil {
		return prefs, err
	}
	if err := json.Unmarshal(raw, &prefs); err != nil {
		return DefaultWorkflowPrefs(), nil
	}
	if prefs.MaxWorkingSteps <= 0 {
		prefs.MaxWorkingSteps = 6
	}
	if prefs.DefaultStepMode != "pinned" {
		prefs.DefaultStepMode = "session"
	}
	return prefs, nil
}

// SaveWorkflow 校验并保存工作流全局设置。
func (s *Store) SaveWorkflow(prefs WorkflowPrefs) (WorkflowPrefs, error) {
	if prefs.MaxWorkingSteps <= 0 {
		prefs.MaxWorkingSteps = 6
	}
	if prefs.MaxWorkingSteps > 32 {
		return WorkflowPrefs{}, problem("invalid_params", "同时进行的步骤上限必须在 1–32 之间。")
	}
	prefs.DefaultStepMode = strings.TrimSpace(prefs.DefaultStepMode)
	if prefs.DefaultStepMode != "pinned" {
		prefs.DefaultStepMode = "session"
	}
	prefs.DefaultStepModel = strings.TrimSpace(prefs.DefaultStepModel)
	if prefs.DefaultStepMode == "pinned" && prefs.DefaultStepModel == "" {
		return WorkflowPrefs{}, problem("invalid_params", "固定步骤模型时必须选择一个模型。")
	}
	cleanPool := make([]string, 0, len(prefs.AutoPool))
	seen := map[string]bool{}
	for _, id := range prefs.AutoPool {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] || len(id) > 200 {
			continue
		}
		seen[id] = true
		cleanPool = append(cleanPool, id)
	}
	prefs.AutoPool = cleanPool
	cleanModels := make([]CustomModelTier, 0, len(prefs.CustomModels))
	for _, item := range prefs.CustomModels {
		item.Model = strings.TrimSpace(item.Model)
		item.Tier = strings.TrimSpace(item.Tier)
		if item.Model == "" {
			continue
		}
		switch item.Tier {
		case "fast", "balanced", "strong":
		default:
			item.Tier = "balanced"
		}
		cleanModels = append(cleanModels, item)
		if len(cleanModels) >= 50 {
			break
		}
	}
	prefs.CustomModels = cleanModels
	data, err := json.Marshal(prefs)
	if err != nil {
		return WorkflowPrefs{}, err
	}
	if err := s.db.Save(storage.Entry{Kind: "config", Key: "workflow", Value: data}); err != nil {
		return WorkflowPrefs{}, err
	}
	return prefs, nil
}
