// 统一 Agent 标识与元数据契约（API 模型与本地 CLI Agent 统一建模为 Agent 选项）。
package agents

// Descriptor 描述一个可选的 Agent 后端（不向 UI 区分 API 与 CLI 分叉）。
type Descriptor struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Model           string `json:"model"`
	SupportsImage   bool   `json:"supportsImage"`
	SupportsEffort  bool   `json:"supportsEffort"`
	DefaultEffort   string `json:"defaultEffort,omitempty"`
	Available       bool   `json:"available"`
}
