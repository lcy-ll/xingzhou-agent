// options.go 定时任务运行配置：项目、智能体与模型、权限收窄、网络、子会话、超时与保留条数，统一存于 target_json。
package routines

import (
	"errors"
	"fmt"
	"strings"
)

// ErrInvalidOptions 表示定时任务的运行配置（权限、超时、保留条数等）不合法。
var ErrInvalidOptions = errors.New("定时任务配置不合法")

// 配置取值范围。
const (
	MaxKeepRuns         = 200
	MaxTimeLimitMinutes = 480
)

// Options 描述一次定时任务触发时的运行环境与收窄后的权限。
type Options struct {
	ProjectPath       string   `json:"projectPath,omitempty"`
	ProjectNone       bool     `json:"projectNone,omitempty"` // 无项目：不绑定任何项目，在独立临时空间运行
	AgentID           string   `json:"agentId,omitempty"`
	ModelID           string   `json:"modelId,omitempty"`
	Effort            string   `json:"effort,omitempty"`
	Permission        string   `json:"permission,omitempty"` // 空表示沿用 Bot 授权；read / workspace / commands
	Network           bool     `json:"network"`
	UnattendedBrowser bool     `json:"unattendedBrowser,omitempty"` // 无人值守自动批准浏览器页面操作（仍需 Agent 开启浏览器操控）
	ExtraReadDirs     []string `json:"extraReadDirs,omitempty"`
	SessionMode       string   `json:"sessionMode,omitempty"` // inherit：由已绑定 Bot 接管
	AllowSubSessions  bool     `json:"allowSubSessions"`
	TimeLimitMinutes  int      `json:"timeLimitMinutes"`
	KeepRuns          int      `json:"keepRuns"`
}

// ParseOptions 从 target_json 解析运行配置；未设置的字段沿用旧任务的宽松默认值。
func ParseOptions(target map[string]any) Options {
	opts := Options{
		Network:          true,
		SessionMode:      "inherit",
		AllowSubSessions: true,
		KeepRuns:         10,
	}
	if target == nil {
		return opts
	}
	opts.ProjectPath = stringValue(target["projectPath"])
	opts.ProjectNone = boolValue(target["projectNone"], false)
	opts.AgentID = stringValue(target["agentId"])
	opts.ModelID = stringValue(target["modelId"])
	opts.Effort = stringValue(target["effort"])
	opts.Permission = strings.ToLower(stringValue(target["permission"]))
	if raw, ok := target["network"]; ok {
		opts.Network = boolValue(raw, true)
	}
	opts.UnattendedBrowser = boolValue(target["unattendedBrowser"], false)
	if raw, ok := target["allowSubSessions"]; ok {
		opts.AllowSubSessions = boolValue(raw, true)
	}
	if mode := stringValue(target["sessionMode"]); mode != "" {
		opts.SessionMode = mode
	}
	opts.TimeLimitMinutes = intValue(target["timeLimitMinutes"])
	if keep := intValue(target["keepRuns"]); keep > 0 {
		opts.KeepRuns = keep
	}
	opts.ExtraReadDirs = stringSlice(target["extraReadDirs"])
	return opts
}

// NormalizeOptions 清理并校验运行配置，补齐默认值。
func NormalizeOptions(opts Options) (Options, error) {
	opts.ProjectPath = strings.TrimSpace(opts.ProjectPath)
	// 「无项目」与具体项目路径互斥：有项目路径时以路径为准。
	if opts.ProjectPath != "" {
		opts.ProjectNone = false
	}
	opts.AgentID = strings.TrimSpace(opts.AgentID)
	opts.ModelID = strings.TrimSpace(opts.ModelID)
	opts.Effort = strings.TrimSpace(opts.Effort)
	opts.Permission = strings.ToLower(strings.TrimSpace(opts.Permission))
	switch opts.Permission {
	case "", "read", "workspace", "commands":
	default:
		return Options{}, fmt.Errorf("%w：权限必须是 read / workspace / commands", ErrInvalidOptions)
	}
	if opts.SessionMode == "" {
		opts.SessionMode = "inherit"
	}
	if opts.SessionMode != "inherit" {
		return Options{}, fmt.Errorf("%w：会话权限模式仅支持跟随已绑定 Bot", ErrInvalidOptions)
	}
	if opts.TimeLimitMinutes < 0 || opts.TimeLimitMinutes > MaxTimeLimitMinutes {
		return Options{}, fmt.Errorf("%w：时间限制需在 0–%d 分钟之间", ErrInvalidOptions, MaxTimeLimitMinutes)
	}
	if opts.KeepRuns <= 0 {
		opts.KeepRuns = 50
	}
	if opts.KeepRuns > MaxKeepRuns {
		opts.KeepRuns = MaxKeepRuns
	}
	cleanDirs := make([]string, 0, len(opts.ExtraReadDirs))
	seen := make(map[string]bool, len(opts.ExtraReadDirs))
	for _, dir := range opts.ExtraReadDirs {
		dir = strings.TrimSpace(dir)
		if dir == "" || seen[dir] {
			continue
		}
		seen[dir] = true
		cleanDirs = append(cleanDirs, dir)
	}
	opts.ExtraReadDirs = cleanDirs
	return opts, nil
}

// WriteOptions 把规范化后的运行配置写回 target_json，空值字段直接移除。
func WriteOptions(target map[string]any, opts Options) {
	if target == nil {
		return
	}
	setOrDelete := func(key, value string) {
		if value != "" {
			target[key] = value
		} else {
			delete(target, key)
		}
	}
	setOrDelete("projectPath", opts.ProjectPath)
	if opts.ProjectNone {
		target["projectNone"] = true
	} else {
		delete(target, "projectNone")
	}
	setOrDelete("agentId", opts.AgentID)
	setOrDelete("modelId", opts.ModelID)
	setOrDelete("effort", opts.Effort)
	setOrDelete("permission", opts.Permission)
	target["network"] = opts.Network
	if opts.UnattendedBrowser {
		target["unattendedBrowser"] = true
	} else {
		delete(target, "unattendedBrowser")
	}
	target["sessionMode"] = opts.SessionMode
	target["allowSubSessions"] = opts.AllowSubSessions
	target["timeLimitMinutes"] = opts.TimeLimitMinutes
	target["keepRuns"] = opts.KeepRuns
	if len(opts.ExtraReadDirs) > 0 {
		target["extraReadDirs"] = opts.ExtraReadDirs
	} else {
		delete(target, "extraReadDirs")
	}
}

func stringValue(v any) string {
	if s, ok := v.(string); ok {
		return strings.TrimSpace(s)
	}
	return ""
}

func boolValue(v any, fallback bool) bool {
	if b, ok := v.(bool); ok {
		return b
	}
	return fallback
}

func stringSlice(v any) []string {
	switch items := v.(type) {
	case []string:
		return append([]string(nil), items...)
	case []any:
		out := make([]string, 0, len(items))
		for _, item := range items {
			if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
				out = append(out, strings.TrimSpace(s))
			}
		}
		return out
	default:
		return nil
	}
}
