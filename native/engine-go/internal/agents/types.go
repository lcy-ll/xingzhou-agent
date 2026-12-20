// Package agents 定义统一 Agent 目录契约：native 自研模型循环、各本地 CLI 引擎与 Gemini.app 均为独立 Agent。
package agents

import "strings"

const (
	// NativeID 是行舟自研模型循环这一内置 Agent 的固定标识。
	NativeID = "native"
	// GeminiID 是 Gemini.app（GeminiDock）独立 Agent 的固定标识。
	GeminiID = "gemini-app"
	// CLIPrefix 是已保存本地 CLI 引擎的 Agent 标识前缀（cli:<引擎ID>）。
	CLIPrefix = "cli:"
	// LegacyModelPrefix 是旧版把模型直接当 Agent 标识时使用的前缀（model:<模型ID>）。
	LegacyModelPrefix = "model:"
)

// Capabilities 声明一个 Agent 后端实际支持的能力，前端与调度按能力而非类型名称分支。
type Capabilities struct {
	// Persistent 表示同一会话跨轮保持内部上下文（native 由线程记录维持，外部 Agent 由常驻连接维持）。
	Persistent bool `json:"persistent"`
	// Resume 表示应用重启或连接回收后可按外部会话 ID 恢复原线程。
	Resume bool `json:"resume"`
	// PlanOnly 表示支持可验证的只读模式。
	PlanOnly bool `json:"planOnly"`
	// Approvals 表示支持把工具/命令审批请求交给行舟决策。
	Approvals bool `json:"approvals"`
	// Images 表示后端可接收图片输入（仍以具体模型 supportsImage 为准）。
	Images bool `json:"images"`
	// ToolEvents 表示会上报可入库的工具调用事件。
	ToolEvents bool `json:"toolEvents"`
	// Usage 表示会返回 token 用量与上下文统计。
	Usage bool `json:"usage"`
	// Steering 表示支持在同一轮执行中追加指令。
	Steering bool `json:"steering"`
}

// Model 描述某个 Agent 下可选的模型，字段与前端 ModelInfo 契约保持一致。
type Model struct {
	ID                string   `json:"id"`
	Name              string   `json:"name"`
	SupportsImage     bool     `json:"supportsImage"`
	SupportsReasoning bool     `json:"supportsReasoning,omitempty"`
	ReasoningEffort   string   `json:"reasoningEffort,omitempty"`
	ReasoningLevels   []string `json:"reasoningLevels,omitempty"`
	ContextWindow     int      `json:"contextWindow,omitempty"`
	MaxOutputTokens   int      `json:"maxOutputTokens,omitempty"`
	UseResponsesAPI   bool     `json:"useResponsesApi,omitempty"`
	CLIEngineID       string   `json:"cliEngineId,omitempty"`
	CLICanReview      bool     `json:"cliCanReview,omitempty"`
	GeminiDock        bool     `json:"geminiDock,omitempty"`
}

// Descriptor 描述一个可选 Agent 及其模型与能力。
type Descriptor struct {
	ID           string       `json:"id"`
	Kind         string       `json:"kind"` // native | codex | pi | acp | gemini-app
	Name         string       `json:"name"`
	Available    bool         `json:"available"`
	Models       []Model      `json:"models"`
	Capabilities Capabilities `json:"capabilities"`
}

// NormalizeID 把历史或混合的 agentId/modelId 归一为规范 Agent 标识：
//   - 旧的 model:<模型ID> 映射回 native（Gemini.app 映射为独立 gemini-app）；
//   - 只给了 CLI 模型 ID（cli:<引擎ID>:<模型ID>）时推导为 cli:<引擎ID>；
//   - 其余已规范的标识原样保留。
func NormalizeID(agentID, modelID string) string {
	agentID = strings.TrimSpace(agentID)
	modelID = strings.TrimSpace(modelID)
	if agentID != "" {
		if strings.HasPrefix(agentID, LegacyModelPrefix) {
			if modelID == GeminiID {
				return GeminiID
			}
			return NativeID
		}
		if agentID == "gemini" || agentID == GeminiID {
			return GeminiID
		}
		return agentID
	}
	if modelID == GeminiID {
		return GeminiID
	}
	if strings.HasPrefix(modelID, CLIPrefix) {
		rest := strings.TrimPrefix(modelID, CLIPrefix)
		if idx := strings.Index(rest, ":"); idx > 0 {
			return CLIPrefix + rest[:idx]
		}
	}
	if modelID == "" {
		return ""
	}
	return NativeID
}

// CLIEngineID 从规范化 CLI Agent 标识（cli:<引擎ID>）中取出已保存的引擎 ID。
func CLIEngineID(agentID string) (string, bool) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(agentID), CLIPrefix)
	if !ok || rest == "" || strings.Contains(rest, ":") {
		return "", false
	}
	return rest, true
}
