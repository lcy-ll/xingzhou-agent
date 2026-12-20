// 授权与审批级别契约。
package approvals

// LocalLevel 为本地项目/文件夹/电脑授权级别。
type LocalLevel string

const (
	LevelRead     LocalLevel = "read"
	LevelWrite    LocalLevel = "write"
	LevelCommands LocalLevel = "commands"
	LevelFull     LocalLevel = "full"
)

// SSHLevel 为 SSH 服务器授权级别。
type SSHLevel string

const (
	SSHRead SSHLevel = "read"
	SSHExec SSHLevel = "exec"
)
