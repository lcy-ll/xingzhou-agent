package task

import (
	"context"
	"errors"
	"time"

	"xingzhou-agent/native/engine-go/internal/workspace"
)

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

type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Details any    `json:"details,omitempty"`
}

func (e *Error) Error() string { return e.Message }

func fail(code, message string) error { return &Error{Code: code, Message: message} }

func ProtocolError(err error) *Error {
	var known *Error
	if errors.As(err, &known) {
		return known
	}
	return &Error{Code: "internal_error", Message: "引擎处理请求失败。"}
}

type Project struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Path         string `json:"path"`
	DirectoryKey string `json:"directoryKey,omitempty"`
}

type Chat struct {
	ID           string    `json:"id"`
	Title        string    `json:"title"`
	ProjectID    *string   `json:"projectId"`
	BotModelID   string    `json:"botModelId,omitempty"`
	Pinned       bool      `json:"pinned,omitempty"`
	Archived     bool      `json:"archived,omitempty"`
	Unread       bool      `json:"unread,omitempty"`
	Hidden       bool      `json:"hidden,omitempty"`
	WorkspaceDir string    `json:"workspaceDir,omitempty"`
	CreatedAt    time.Time `json:"createdAt"`
	UpdatedAt    time.Time `json:"updatedAt"`
}

type ChatSummary struct {
	Chat
	ActiveTaskID *string `json:"activeTaskId"`
}

type ImageInput struct {
	MediaType  string `json:"mediaType"`
	DataBase64 string `json:"dataBase64"`
}

type Image struct {
	ID        string `json:"id"`
	MediaType string `json:"mediaType"`
	SizeBytes int    `json:"sizeBytes"`
}

type ImageData struct {
	Image
	DataBase64 string `json:"dataBase64"`
}

type Message struct {
	ID            string    `json:"id"`
	Role          string    `json:"role"`
	Text          string    `json:"text"`
	Images        []Image   `json:"images"`
	TaskID        string    `json:"taskId"`
	CreatedAt     time.Time `json:"createdAt"`
	DurationMS    *int64    `json:"durationMs,omitempty"`
	ToolStepCount int       `json:"toolStepCount,omitempty"`
}

type Model struct {
	CLIEngineID       string   `json:"cliEngineId,omitempty"`
	CLICanReview      bool     `json:"cliCanReview,omitempty"`
	ID                string   `json:"id"`
	Name              string   `json:"name"`
	SupportsImage     bool     `json:"supportsImage"`
	SupportsReasoning bool     `json:"supportsReasoning,omitempty"`
	ReasoningEffort   string   `json:"reasoningEffort,omitempty"`
	ReasoningLevels   []string `json:"reasoningLevels,omitempty"`
	ContextWindow     int      `json:"contextWindow,omitempty"`
	MaxOutputTokens   int      `json:"maxOutputTokens,omitempty"`
	UseResponsesAPI   bool     `json:"useResponsesApi,omitempty"`
}

func ValidReasoningEffort(effort string) bool {
	switch effort {
	case "", "none", "minimal", "low", "medium", "high", "xhigh", "max":
		return true
	default:
		return false
	}
}

type ModelSettings struct {
	ModelID *string `json:"modelId"`
}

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
	Error              *Error    `json:"error,omitempty"`
	CreatedAt          time.Time `json:"createdAt"`
}

type Event struct {
	TaskID string    `json:"taskId"`
	Seq    int       `json:"seq"`
	At     time.Time `json:"at"`
	Type   string    `json:"type"`
	Data   any       `json:"data"`
}

type EventPage struct {
	Events            []Event `json:"events"`
	NextSeq           int     `json:"nextSeq"`
	FirstAvailableSeq int     `json:"firstAvailableSeq"`
	LastSeq           int     `json:"lastSeq"`
	HasMore           bool    `json:"hasMore"`
}

type Page[T any] struct {
	Items      []T     `json:"items"`
	NextCursor *string `json:"nextCursor"`
}

type SendInput struct {
	ChatID          string         `json:"chatId"`
	ClientMessageID string         `json:"clientMessageId"`
	Text            string         `json:"text"`
	Images          []ImageInput   `json:"images"`
	ModelID         string         `json:"modelId"`
	ReasoningEffort string         `json:"reasoningEffort,omitempty"`
	PlanOnly        bool           `json:"planOnly,omitempty"`
	RequireApproval bool           `json:"requireApproval,omitempty"`
	Scenario        string         `json:"scenario"`
	Draft           *ComposerDraft `json:"draft,omitempty"`
	RetryTaskID     string         `json:"retryTaskId,omitempty"`
}

type SendResult struct {
	Task             Record  `json:"task"`
	UserMessage      Message `json:"userMessage"`
	AssistantMessage Message `json:"assistantMessage"`
	LastSeq          int     `json:"lastSeq"`
}

type Source struct {
	Title string `json:"title"`
	URL   string `json:"url"`
}

type FileResult struct {
	Undone       bool   `json:"undone,omitempty"`
	Path         string `json:"path"`
	AbsolutePath string `json:"absolutePath,omitempty"`
	Change       string `json:"change"`
	Diff         string `json:"diff"`
	Added        *int   `json:"added,omitempty"`
	Removed      *int   `json:"removed,omitempty"`
}

type Turn struct {
	Role   string
	Text   string
	Images []ImageData
}

type ApprovalRequest struct {
	Options  []string `json:"options,omitempty"`
	Multiple bool     `json:"multiple,omitempty"`

	ID       string `json:"id"`
	Tool     string `json:"tool"`
	Action   string `json:"action"`
	Target   string `json:"target"`
	Detail   string `json:"detail,omitempty"`
	Category string `json:"category"`
}

type BotBrief struct {
	ChatID    string `json:"chatId"`
	Name      string `json:"name"`
	ModelID   string `json:"modelId"`
	ModelName string `json:"modelName"`
	CanReview bool   `json:"canReview"`
	Busy      bool   `json:"busy"`
}

type DelegateResult struct {
	BotName string   `json:"botName"`
	ChatID  string   `json:"chatId"`
	TaskID  string   `json:"taskId"`
	Status  string   `json:"status"`
	Summary string   `json:"summary"`
	Files   []string `json:"files,omitempty"`
}

type RunInput struct {
	Title           func(string)
	ID              string
	BotName         string
	TeamRole        string
	Scenario        string
	ModelID         string
	ReasoningEffort string
	PlanOnly        bool
	RequireApproval bool
	Project         *Project
	WorkspacePath   string
	Turns           []Turn
	Recovery        []RecoveryRun
	ProjectBots     []BotBrief
	DelegateBot     func(ctx context.Context, botRef, goal string, readOnly bool) (DelegateResult, error)
	Steering        func(final bool) []string
	Ask             func(context.Context, ApprovalRequest) (string, error)
	Approve         func(ctx context.Context, req ApprovalRequest) (bool, error)
}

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

type Activity struct {
	Phase  string `json:"phase"`
	Label  string `json:"label"`
	Tool   string `json:"tool,omitempty"`
	Detail string `json:"detail,omitempty"`
	Bytes  int    `json:"bytes,omitempty"`
}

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

type Runner interface {
	Models() []Model
	Validate(scenario string, project *string) error
	Run(ctx context.Context, input RunInput, emit func(Update)) error
}

type WorkspaceRunner interface {
	ResolveProject(path string) (canonical string, identity string, err error)
	CanUndo(taskID string) (string, error)
	Undo(taskID string, project Project) error
}
