// 统一会话线程领域类型（第一阶段契约包，后续阶段接管旧 chatState）。
package sessions

// Kind 标识统一会话的类型。
type Kind string

const (
	KindDirect   Kind = "direct"
	KindBotMain  Kind = "bot_main"
	KindBotWork  Kind = "bot_work"
	KindGroup    Kind = "group"
	KindTaskStep Kind = "task_step"
)

// Session 描述 SQLite sessions 表对应的统一线程元数据。
type Session struct {
	ID           string  `json:"id"`
	Kind         Kind    `json:"kind"`
	Origin       string  `json:"origin"`
	ProjectPath  *string `json:"projectPath,omitempty"`
	WorktreeJSON *string `json:"worktreeJson,omitempty"`
	AgentID      string  `json:"agentId"`
	Model        string  `json:"model"`
	Effort       string  `json:"effort"`
	Mode         string  `json:"mode"`
	Title        string  `json:"title"`
	Status       string  `json:"status"`
	BotID        *string `json:"botId,omitempty"`
	BotChatID    *string `json:"botChatId,omitempty"`
	RequestID    *string `json:"requestId,omitempty"`
	GroupID      *string `json:"groupId,omitempty"`
	TaskID       *string `json:"taskId,omitempty"`
	StepID       *string `json:"stepId,omitempty"`
	ParentID     *string `json:"parentId,omitempty"`
	CreatedAt    string  `json:"createdAt"`
	UpdatedAt    string  `json:"updatedAt"`
	ArchivedAt   *string `json:"archivedAt,omitempty"`
}
