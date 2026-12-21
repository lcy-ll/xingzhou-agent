// 任务领域模型与执行器接口定义：声明协议错误、项目、会话、消息、事件、用量、审批及 Runner/WorkspaceRunner 抽象。
package task

import (
	"context"
	"errors"
	"time"

	"xingzhou-agent/native/engine-go/internal/workspace"
)

// 引擎全局协议与内存资源配额上限。
const (
	MaxImages      = 4
	MaxImageBytes  = 3 * 1024 * 1024
	MaxTextBytes   = 64 * 1024
	MaxPageSize    = 50
	MaxEvents      = 128
	MaxStoredChats = 128
	MaxStoredTasks = 256
	MaxActiveTasks = 8
	MaxImageMemory = 64 * 1024 * 1024
)

// Error 表示遵循 IPC 协议的结构化业务错误（含机器可读错误码与面向用户的提示文案）。
type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Details any    `json:"details,omitempty"`
}

// Error 返回面向用户的错误消息，满足标准 error 接口。
func (e *Error) Error() string { return e.Message }

// fail 构造指定错误码与消息的协议 Error。
func fail(code, message string) error { return &Error{Code: code, Message: message} }

// ProtocolError 将任意 Go error 归一为可序列化的协议 Error，未知内部错误统一脱敏为 internal_error。
func ProtocolError(err error) *Error {
	var known *Error
	if errors.As(err, &known) {
		return known
	}
	return &Error{Code: "internal_error", Message: "引擎处理请求失败。"}
}

// Project 表示已绑定到引擎的本地项目目录及其稳定内核身份键。
type Project struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Path         string `json:"path"`
	DirectoryKey string `json:"directoryKey,omitempty"`
}

// Chat 表示一条普通对话、侧边隐藏提问或项目专属 Bot 会话的元数据。
type Chat struct {
	ID           string    `json:"id"`
	Title        string    `json:"title"`
	ProjectID    *string   `json:"projectId"`
	BotModelID   string    `json:"botModelId,omitempty"`
	GroupID      string    `json:"groupId,omitempty"`
	GroupBotID   string    `json:"groupBotId,omitempty"`
	Pinned       bool      `json:"pinned,omitempty"`
	Archived     bool      `json:"archived,omitempty"`
	Unread       bool      `json:"unread,omitempty"`
	Hidden       bool      `json:"hidden,omitempty"`
	WorkspaceDir string    `json:"workspaceDir,omitempty"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

// ChatSummary 在 Chat 基础上附加当前正在运行的活跃任务 ID。
type ChatSummary struct {
	Chat
	ActiveTaskID *string `json:"activeTaskId"`
}

// ImageInput 表示前端上传的单张 Base64 编码图片载荷。
type ImageInput struct {
	MediaType  string `json:"mediaType"`
	DataBase64 string `json:"dataBase64"`
}

// Image 表示已入库图片的元数据（不含二进制正文）。
type Image struct {
	ID        string `json:"id"`
	MediaType string `json:"mediaType"`
	SizeBytes int    `json:"sizeBytes"`
}

// ImageData 包含图片元数据与按需读取的 Base64 编码正文。
type ImageData struct {
	Image
	DataBase64 string `json:"dataBase64"`
}

// Message 表示会话中的一条用户或助手消息，与单次任务 ID 绑定。
type Message struct {
	ID            string    `json:"id"`
	Role          string    `json:"role"`
	Text          string    `json:"text"`
	Images        []Image   `json:"images"`
	TaskID        string    `json:"taskId"`
	TeamBrief     bool      `json:"teamBrief,omitempty"`
	CreatedAt     time.Time `json:"createdAt"`
	DurationMS    *int64    `json:"durationMs,omitempty"`
	ToolStepCount int       `json:"toolStepCount,omitempty"`
	// Reaction 为用户对这条消息的表情反馈（单个 emoji，空字符串表示未反馈）。
	Reaction string `json:"reaction,omitempty"`
}

// Model 描述一个可选的大模型或本地 CLI 引擎的能力元数据与上下文窗口配置。
// Provider 为模型来源名称（提供商名称或本地 CLI 引擎名称），Local 表示模型来自本机地址的提供商。
type Model struct {
	CLIEngineID       string   `json:"cliEngineId,omitempty"`
	CLICanReview      bool     `json:"cliCanReview,omitempty"`
	GeminiDock        bool     `json:"geminiDock,omitempty"`
	ID                string   `json:"id"`
	Name              string   `json:"name"`
	Provider          string   `json:"provider,omitempty"`
	Local             bool     `json:"local,omitempty"`
	SupportsImage     bool     `json:"supportsImage"`
	SupportsReasoning bool     `json:"supportsReasoning,omitempty"`
	ReasoningEffort   string   `json:"reasoningEffort,omitempty"`
	ReasoningLevels   []string `json:"reasoningLevels,omitempty"`
	ContextWindow     int      `json:"contextWindow,omitempty"`
	MaxOutputTokens   int      `json:"maxOutputTokens,omitempty"`
	UseResponsesAPI   bool     `json:"useResponsesApi,omitempty"`
}

// ValidReasoningEffort 校验推理强度档位是否属于协议允许的枚举值（空字符串表示默认）。
func ValidReasoningEffort(effort string) bool {
	switch effort {
	case "", "none", "minimal", "low", "medium", "high", "xhigh", "max":
		return true
	default:
		return false
	}
}

// ModelSettings 表示当前全局选中的默认模型设置。
type ModelSettings struct {
	ModelID *string `json:"modelId"`
}

// Record 记录单次任务的标识、所属会话/项目/团队、关联消息对、模型与生命周期状态。
type Record struct {
	ID                 string    `json:"id"`
	ChatID             string    `json:"chatId"`
	TeamID             string    `json:"teamId,omitempty"`
	TeamRole           string    `json:"teamRole,omitempty"`
	ProjectID          *string   `json:"projectId"`
	UserMessageID      string    `json:"userMessageId"`
	AssistantMessageID string    `json:"assistantMessageId"`
	ModelID            string    `json:"modelId"`
	Status             string    `json:"status"`
	PlanOnly           bool      `json:"planOnly,omitempty"`
	Error              *Error    `json:"error,omitempty"`
	CreatedAt          time.Time `json:"createdAt"`
}

// Event 表示任务执行期间按序号单调递增产出的单条状态、增量文本或工具事件。
type Event struct {
	TaskID string    `json:"taskId"`
	Seq    int       `json:"seq"`
	At     time.Time `json:"at"`
	Type   string    `json:"type"`
	Data   any       `json:"data"`
}

// EventPage 表示按游标拉取的任务事件分页及当前可用序号窗口范围。
type EventPage struct {
	Events            []Event `json:"events"`
	NextSeq           int     `json:"nextSeq"`
	FirstAvailableSeq int     `json:"firstAvailableSeq"`
	LastSeq           int     `json:"lastSeq"`
	HasMore           bool    `json:"hasMore"`
}

// Page 是通用的游标分页返回容器。
type Page[T any] struct {
	Items      []T     `json:"items"`
	NextCursor *string `json:"nextCursor"`
}

// SendInput 封装用户发送一条消息并启动任务所需的全部请求参数。
type SendInput struct {
	ChatID          string         `json:"chatId"`
	ClientMessageID string         `json:"clientMessageId"`
	Text            string         `json:"text"`
	Images          []ImageInput   `json:"images"`
	ModelID         string         `json:"modelId"`
	ReasoningEffort string         `json:"reasoningEffort,omitempty"`
	PlanOnly        bool           `json:"planOnly,omitempty"`
	RequireApproval bool           `json:"requireApproval,omitempty"`
	AutoReview      bool           `json:"autoReview,omitempty"`
	Scenario        string         `json:"scenario"`
	Draft           *ComposerDraft `json:"draft,omitempty"`
	RetryTaskID     string         `json:"retryTaskId,omitempty"`
}

// SendResult 返回新建（或幂等命中）任务记录、成对的 user/assistant 消息及最新事件序号。
type SendResult struct {
	Task             Record  `json:"task"`
	UserMessage      Message `json:"userMessage"`
	AssistantMessage Message `json:"assistantMessage"`
	LastSeq          int     `json:"lastSeq"`
}

// Source 表示联网搜索引用的一条网页来源标题与链接。
type Source struct {
	Title string `json:"title"`
	URL   string `json:"url"`
}

// FileResult 记录任务修改或创建的单个文件差异预览、增删统计与撤销状态。
type FileResult struct {
	Undone       bool   `json:"undone,omitempty"`
	Path         string `json:"path"`
	AbsolutePath string `json:"absolutePath,omitempty"`
	Change       string `json:"change"`
	Diff         string `json:"diff"`
	Added        *int   `json:"added,omitempty"`
	Removed      *int   `json:"removed,omitempty"`
}

// Turn 表示传递给底层模型执行器的单条历史对话轮次（文本与附带图片）。
type Turn struct {
	Role   string
	Text   string
	Images []ImageData
}

// ApprovalRequest 描述需要用户交互确认的工具审批或 ask_user 选项提问请求。
type ApprovalRequest struct {
	Options  []string `json:"options,omitempty"`
	Multiple bool     `json:"multiple,omitempty"`

	ID             string `json:"id"`
	Tool           string `json:"tool"`
	Action         string `json:"action"`
	Target         string `json:"target"`
	Detail         string `json:"detail,omitempty"`
	Category       string `json:"category"`
	NoCache        bool   `json:"noCache,omitempty"`
	AllowTaskGrant bool   `json:"allowTaskGrant,omitempty"`
	// Preview 是写入/编辑/补丁审批前生成的内存差异预览（unified diff），不落盘。
	Preview string `json:"preview,omitempty"`
}

// BotBrief 向主会话暴露同项目下可供动态委派的其他 Bot 摘要信息。
type BotBrief struct {
	ChatID    string `json:"chatId"`
	Name      string `json:"name"`
	ModelID   string `json:"modelId"`
	ModelName string `json:"modelName"`
	CanReview bool   `json:"canReview"`
	Busy      bool   `json:"busy"`
}

// DelegateResult 汇总被委派 Bot 子任务的执行状态、结论摘要与涉及文件清单。
type DelegateResult struct {
	BotName string   `json:"botName"`
	ChatID  string   `json:"chatId"`
	TaskID  string   `json:"taskId"`
	Status  string   `json:"status"`
	Summary string   `json:"summary"`
	Files   []string `json:"files,omitempty"`
	Usage   *Usage   `json:"usage,omitempty"`
}

// StartWorkRequest 描述 Bot 通过 start_work 工具派发项目工作会话的参数。
type StartWorkRequest struct {
	ProjectPath string `json:"projectPath"`
	Title       string `json:"title"`
	Prompt      string `json:"prompt"`
	Worktree    bool   `json:"worktree,omitempty"`
	Visibility  string `json:"visibility,omitempty"`
}

// StartWorkResult 描述 start_work 工具返回的工作会话标识与初始状态。
type StartWorkResult struct {
	WorkID    string `json:"workId"`
	SessionID string `json:"sessionId"`
	Status    string `json:"status"`
}

// ReportStepRequest 描述工作流步骤会话通过 report_step 工具提交的结果。
type ReportStepRequest struct {
	Outcome      string   `json:"outcome"`
	Note         string   `json:"note,omitempty"`
	DocumentRef  string   `json:"documentRef,omitempty"`
	Deliverables []string `json:"deliverables,omitempty"`
}

// ReportStepResult 描述 report_step 被引擎接受后的任务状态与去向步骤。
type ReportStepResult struct {
	Accepted   bool     `json:"accepted"`
	TaskStatus string   `json:"taskStatus,omitempty"`
	NextSteps  []string `json:"nextSteps,omitempty"`
}

// RunInput 是任务服务向底层 Runner 传递的单次执行上下文与全部交互回调函数集合。
type RunInput struct {
	Title     func(string)
	ID        string
	BotID     string
	BotChatID string
	BotName   string
	RoleMD    string
	TeamRole  string
	Scenario  string
	// DisableTools 为纯聊天群聊开启：不加载工具定义也不连接外部 MCP，避免每次请求重复携带工具开销与工具循环。
	DisableTools bool
	// AgentID 是规范化 Agent 标识（native / cli:<引擎ID> / gemini-app）；为空时由 ModelID 推导。
	AgentID string
	// SessionID 是行舟会话标识；外部 Agent 按其维持常驻连接并持久化外部会话 ID。
	SessionID string
	// ExternalSessionID 是该会话已保存的外部 Agent 线程/会话标识，用于恢复常驻连接或重启后续接。
	ExternalSessionID string
	// OnExternalSession 在建连或恢复后回调，把新的外部会话标识写回会话记录。
	OnExternalSession func(agentID, externalSessionID string) error
	ModelID           string
	ReasoningEffort   string
	PlanOnly          bool
	RequireApproval   bool
	AutoReview        bool
	// DisableSubSessions 为定时任务关闭「允许派生子会话」时使用：不暴露也不允许 start_work / handoff_to_bot。
	DisableSubSessions bool
	// NetworkDisabled 为定时任务关闭「使用网络」时使用：不暴露联网搜索等网络工具。
	NetworkDisabled bool
	Project           *Project
	WorkspacePath     string
	Turns             []Turn
	Recovery          []RecoveryRun
	ProjectBots       []BotBrief
	DelegateBot       func(ctx context.Context, botRef, goal string, readOnly bool) (DelegateResult, error)
	OnStartWork       func(ctx context.Context, req StartWorkRequest) (StartWorkResult, error)
	OnHandoffToBot    func(ctx context.Context, req HandoffRequest) (HandoffResult, error)
	SSHTool           func(ctx context.Context, toolName string, args map[string]any) (string, error)
	OnReportStep      func(ctx context.Context, req ReportStepRequest) (ReportStepResult, error)
	Steering          func(final bool) []string
	Ask               func(context.Context, ApprovalRequest) (string, error)
	Approve           func(ctx context.Context, req ApprovalRequest) (bool, error)
}

// HandoffRequest 描述 Bot 通过 handoff_to_bot 工具向其他 Bot 发起交接的参数。
type HandoffRequest struct {
	Target      string `json:"target"`
	Prompt      string `json:"prompt"`
	ProjectPath string `json:"projectPath,omitempty"`
}

// HandoffResult 描述 handoff_to_bot 交接执行后的结果摘要。
type HandoffResult struct {
	TargetBotID  string `json:"targetBotId"`
	TargetHandle string `json:"targetHandle"`
	TargetName   string `json:"targetName"`
	SessionID    string `json:"sessionId"`
	Status       string `json:"status"`
	Summary      string `json:"summary"`
}

// Result 汇总单次任务产生的决策记录、文件变更、搜索来源、命令输出、工具轨迹与用量数据。
type Result struct {
	Decisions    []string                  `json:"decisions,omitempty"`
	TaskID       string                    `json:"taskId"`
	Files        []FileResult              `json:"files"`
	Sources      []Source                  `json:"sources"`
	Undo         string                    `json:"undo"`
	Usage        *Usage                    `json:"usage,omitempty"`
	ContextSteps []ContextStep             `json:"contextSteps,omitempty"`
	Commands     []workspace.CommandResult `json:"commands,omitempty"`
	ToolSteps    []ToolStep                `json:"toolSteps,omitempty"`
}

// Artifact 描述会话任务产物文件（网页、文档、表格、图片等可预览产物）的最新版本引用。
type Artifact struct {
	TaskID       string    `json:"taskId"`
	ChatID       string    `json:"chatId"`
	ProjectID    string    `json:"projectId,omitempty"`
	Path         string    `json:"path"`
	AbsolutePath string    `json:"absolutePath,omitempty"`
	Title        string    `json:"title"`
	Kind         string    `json:"kind"`
	Change       string    `json:"change"`
	Undone       bool      `json:"undone,omitempty"`
	Added        int       `json:"added,omitempty"`
	Removed      int       `json:"removed,omitempty"`
	CreatedAt    time.Time `json:"createdAt"`
}

// ToolStep 记录任务过程中单次工具调用的名称、状态、耗时、输出摘要与代码增删行数。
type ToolStep struct {
	ID         string    `json:"id"`
	Name       string    `json:"name"`
	Status     string    `json:"status"`
	At         time.Time `json:"at"`
	DurationMS int64     `json:"durationMs,omitempty"`
	Detail     string    `json:"detail,omitempty"`
	Output     string    `json:"output,omitempty"`
	Added      int       `json:"added,omitempty"`
	Removed    int       `json:"removed,omitempty"`
}

// Usage 汇总单次任务累计消耗的 Token 统计、当前上下文占用与最新轮次构成。
type Usage struct {
	InputTokens   int               `json:"inputTokens"`
	OutputTokens  int               `json:"outputTokens"`
	TotalTokens   int               `json:"totalTokens"`
	ContextTokens int               `json:"contextTokens"`
	ContextWindow int               `json:"contextWindow,omitempty"`
	Source        string            `json:"source"`
	ContextSource string            `json:"contextSource"`
	Rounds        int               `json:"rounds"`
	Breakdown     *ContextBreakdown `json:"breakdown,omitempty"`
}

// ContextBreakdown 是单次模型请求的上下文分类估算（单位 token）。
type ContextBreakdown struct {
	System      int `json:"system"`
	Skills      int `json:"skills"`
	Injected    int `json:"injected"`
	Tools       int `json:"tools"`
	User        int `json:"user"`
	Assistant   int `json:"assistant"`
	Reasoning   int `json:"reasoning"`
	ToolCalls   int `json:"toolCalls"`
	ToolResults int `json:"toolResults"`
	Images      int `json:"images"`
}

// Sum 返回所有上下文分类估算 Token 的总和。
func (b ContextBreakdown) Sum() int {
	return b.System + b.Skills + b.Injected + b.Tools + b.User + b.Assistant + b.Reasoning + b.ToolCalls + b.ToolResults + b.Images
}

// ContextItem 是上下文浏览器里的单个条目，如一个工具定义、一条用户消息或一段注入内容。
type ContextItem struct {
	Label   string `json:"label"`
	Tokens  int    `json:"tokens"`
	Preview string `json:"preview,omitempty"`
}

// ContextGroup 汇总某一类上下文的条目数量、token 与明细（明细超限时折叠为「其余 N 项」）。
type ContextGroup struct {
	Category string        `json:"category"`
	Count    int           `json:"count"`
	Tokens   int           `json:"tokens"`
	Items    []ContextItem `json:"items,omitempty"`
}

// ContextStep 保存一次模型请求的上下文快照，用于逐轮时间线与构成洞察。
type ContextStep struct {
	CachedTokens  *int             `json:"cachedTokens,omitempty"`
	TaskID        string           `json:"taskId,omitempty"`
	Round         int              `json:"round"`
	At            time.Time        `json:"at"`
	InputTokens   int              `json:"inputTokens"`
	OutputTokens  int              `json:"outputTokens"`
	ContextTokens int              `json:"contextTokens"`
	ContextWindow int              `json:"contextWindow,omitempty"`
	Source        string           `json:"source"`
	Breakdown     ContextBreakdown `json:"breakdown"`
	Groups        []ContextGroup   `json:"groups,omitempty"`
	Replied       bool             `json:"replied,omitempty"`
	DurationMS    int64            `json:"durationMs,omitempty"`
	WaitMS        int64            `json:"waitMs,omitempty"`
	ThinkMS       int64            `json:"thinkMs,omitempty"`
	ReplyMS       int64            `json:"replyMs,omitempty"`
	Compactions   int              `json:"compactions,omitempty"`
	Prunes        int              `json:"prunes,omitempty"`
}

// Activity 表示流式推送给前端展示的实时阶段性活动指示（如思考中、调用工具等）。
type Activity struct {
	Phase  string `json:"phase"`
	Label  string `json:"label"`
	Tool   string `json:"tool,omitempty"`
	Detail string `json:"detail,omitempty"`
	Bytes  int    `json:"bytes,omitempty"`
}

// Update 是 Runner 向任务服务推送的单次增量输出载体，每次仅填充对应的一种事件字段。
type Update struct {
	Text        string
	ToolName    string
	ToolStatus  string
	ToolDetail  string
	ToolOutput  string
	ToolAdded   int
	ToolRemoved int
	Source      *Source
	File        *FileResult
	Usage       *Usage
	ContextStep *ContextStep
	Command     *workspace.CommandResult
	Activity    *Activity
}

// Runner 定义任务执行器抽象（真实模型引擎 live.Runner 与演示模拟引擎 MockRunner 均实现此接口）。
type Runner interface {
	Models() []Model
	Validate(scenario string, project *string) error
	Run(ctx context.Context, input RunInput, emit func(Update)) error
}

// WorkspaceRunner 是支持真实项目路径身份解析与文件撤销能力的扩展执行器接口。
type WorkspaceRunner interface {
	ResolveProject(path string) (canonical string, identity string, err error)
	CanUndo(taskID string) (string, error)
	Undo(taskID string, project Project) error
}
