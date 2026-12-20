// 群聊新关系表契约类型（现有运行时群聊仍由 internal/task/group.go 驱动，避免行为回退）。
package groups

// Record 对应 SQLite groups 表记录。
type Record struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	AvatarJSON     string   `json:"avatarJson"`
	SessionID      string   `json:"sessionId"`
	ProjectPath    *string  `json:"projectPath,omitempty"`
	MemberIDs      []string `json:"memberIds"`
	DiscussionMode string   `json:"discussionMode"`
	Rounds         int      `json:"rounds"`
	Order          []string `json:"order"`
	Paused         bool     `json:"paused"`
	ActiveRound    int      `json:"activeRound"`
	Archived       bool     `json:"archived"`
	CreatedAt      string   `json:"createdAt"`
	UpdatedAt      string   `json:"updatedAt"`
}
