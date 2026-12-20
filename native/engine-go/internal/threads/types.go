// 统一线程条目类型（所有会话、群聊与工作流步骤共用 thread_entries 表）。
package threads

// Entry 对应 SQLite thread_entries 表中的单条有序事件记录。
type Entry struct {
	SessionID   string  `json:"sessionId"`
	Seq         int64   `json:"seq"`
	Kind        string  `json:"kind"`
	PayloadJSON string  `json:"payloadJson"`
	BlobRef     *string `json:"blobRef,omitempty"`
	CreatedAt   string  `json:"createdAt"`
}
