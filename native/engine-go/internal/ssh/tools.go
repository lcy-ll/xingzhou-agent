// SSH Agent 工具处理器：实现 ssh_list_servers / ssh_read_file / ssh_exec / ssh_list_ports，统一做授权、审批、租约与审计。
package ssh

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"xingzhou-agent/native/engine-go/internal/task"
)

// BotGrant 表示 Bot 拥有的单条 SSH 服务器授权。
type BotGrant struct {
	ServerID string
	Level    string // read | exec
}

// ToolContext 封装单次 Bot 运行期间的 SSH 工具上下文。
type ToolContext struct {
	BotID     string
	SessionID string
	Grants    []BotGrant
	Approve   func(ctx context.Context, req task.ApprovalRequest) (bool, error)
	// PlanOnly 为 true 时禁止执行类工具（ssh_exec），只允许只读查询。
	PlanOnly bool
}

func (tc ToolContext) grantFor(serverID string) string {
	best := ""
	for _, g := range tc.Grants {
		if g.ServerID == serverID || g.ServerID == "*" {
			lvl := strings.ToLower(strings.TrimSpace(g.Level))
			if lvl == "exec" {
				return "exec"
			}
			if lvl == "read" && best == "" {
				best = "read"
			}
		}
	}
	return best
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func strArg(args map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := args[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func intArg(args map[string]any, def int, keys ...string) int {
	for _, k := range keys {
		v, ok := args[k]
		if !ok || v == nil {
			continue
		}
		switch n := v.(type) {
		case float64:
			return int(n)
		case int:
			return n
		case int64:
			return int(n)
		case string:
			if parsed, err := strconv.Atoi(strings.TrimSpace(n)); err == nil {
				return parsed
			}
		}
	}
	return def
}

// ExecuteTool 执行指定的 SSH 工具，严格校验 Bot 授权、高危/生产审批、租约复用并写入审计日志。
func (s *Store) ExecuteTool(ctx context.Context, tc ToolContext, toolName string, args map[string]any) (string, error) {
	if s == nil {
		return "", errors.New("SSH 服务尚未就绪")
	}
	if args == nil {
		args = map[string]any{}
	}
	if toolName == "ssh_exec" && tc.PlanOnly {
		return "", errors.New("只读模式（PlanOnly）下禁止执行 ssh_exec")
	}

	if toolName == "ssh_list_servers" {
		servers, err := s.ListServers()
		if err != nil {
			return "", err
		}
		type item struct {
			ID         string `json:"id"`
			Name       string `json:"name"`
			Host       string `json:"host"`
			Port       int    `json:"port"`
			User       string `json:"user"`
			Production bool   `json:"production"`
			GrantLevel string `json:"grantLevel"`
			Notes      string `json:"notes,omitempty"`
		}
		var visible []item
		for _, sv := range servers {
			lvl := tc.grantFor(sv.ID)
			if lvl == "" {
				continue
			}
			visible = append(visible, item{
				ID:         sv.ID,
				Name:       sv.Name,
				Host:       sv.Host,
				Port:       sv.Port,
				User:       sv.User,
				Production: sv.Production,
				GrantLevel: lvl,
				Notes:      sv.Notes,
			})
		}
		code := 0
		_ = s.RecordAudit(AuditEntry{
			ServerID:  "*",
			BotID:     tc.BotID,
			SessionID: tc.SessionID,
			Command:   "ssh_list_servers",
			ExitCode:  &code,
		})
		if visible == nil {
			visible = []item{}
		}
		raw, _ := json.MarshalIndent(map[string]any{"servers": visible}, "", "  ")
		return string(raw), nil
	}

	serverID := strArg(args, "server_id", "serverId", "server")
	if serverID == "" {
		return "", errors.New("缺少参数 server_id")
	}
	sv, err := s.GetServer(serverID)
	if err != nil {
		return "", err
	}
	grantLevel := tc.grantFor(sv.ID)

	var remoteCmd, auditCmd, approvalTarget, approvalDetail string
	timeoutSec := DefaultExecTimeoutSec

	switch toolName {
	case "ssh_read_file":
		path := strArg(args, "path", "file_path", "filePath")
		if path == "" {
			return "", errors.New("缺少参数 path")
		}
		maxLines := intArg(args, 200, "max_lines", "maxLines")
		if maxLines <= 0 {
			maxLines = 200
		}
		if maxLines > 1000 {
			maxLines = 1000
		}
		maxBytes := intArg(args, 32*1024, "max_bytes", "maxBytes")
		if maxBytes <= 0 {
			maxBytes = 32 * 1024
		}
		if maxBytes > MaxOutputBytes {
			maxBytes = MaxOutputBytes
		}
		remoteCmd = fmt.Sprintf("head -n %d -- %s | head -c %d", maxLines, shellSingleQuote(path), maxBytes)
		auditCmd = fmt.Sprintf("ssh_read_file %s (maxLines=%d, maxBytes=%d)", path, maxLines, maxBytes)
		approvalTarget = fmt.Sprintf("%s:%s", sv.Name, path)
		approvalDetail = auditCmd
		timeoutSec = 30

	case "ssh_list_ports":
		remoteCmd = "ss -ltn 2>/dev/null || netstat -an 2>/dev/null | grep -i listen"
		auditCmd = "ssh_list_ports"
		approvalTarget = sv.Name
		approvalDetail = "列出监听端口 (ss -ltn / netstat -an)"
		timeoutSec = 20

	case "ssh_exec":
		command := strArg(args, "command", "cmd")
		if command == "" {
			return "", errors.New("缺少参数 command")
		}
		timeoutSec = intArg(args, DefaultExecTimeoutSec, "timeout_sec", "timeoutSec", "timeout")
		remoteCmd = command
		auditCmd = command
		approvalTarget = sv.Name
		approvalDetail = command

	default:
		return "", fmt.Errorf("未知的 SSH 工具: %s", toolName)
	}

	decision := EvaluatePolicy(sv, grantLevel, toolName, remoteCmd)
	if !decision.Allowed {
		deniedCode := -1
		_ = s.RecordAudit(AuditEntry{
			ServerID:  sv.ID,
			BotID:     tc.BotID,
			SessionID: tc.SessionID,
			Command:   "[DENIED] " + auditCmd,
			ExitCode:  &deniedCode,
		})
		return "", errors.New(decision.Reason)
	}

	needApproval := decision.NeedsApproval
	if needApproval && !decision.BypassLease && toolName == "ssh_exec" {
		if active, lErr := s.HasActiveLease(tc.SessionID, tc.BotID, sv.ID, "exec"); lErr == nil && active {
			needApproval = false
		}
	}

	if needApproval {
		if tc.Approve == nil {
			deniedCode := -1
			_ = s.RecordAudit(AuditEntry{
				ServerID:  sv.ID,
				BotID:     tc.BotID,
				SessionID: tc.SessionID,
				Command:   "[APPROVAL_REQUIRED] " + auditCmd,
				ExitCode:  &deniedCode,
			})
			return "", fmt.Errorf("需要人工审批：%s（服务器：%s，生产环境：%v）", decision.Reason, sv.Name, sv.Production)
		}
		category := "ssh_exec"
		if sv.Production {
			category = "ssh_production"
		} else if decision.HighRiskReason != "" {
			category = "ssh_high_risk"
		}
		approved, aErr := tc.Approve(ctx, task.ApprovalRequest{
			ID:             newPrefixedID("sshapr"),
			Tool:           toolName,
			Action:         decision.Reason,
			Target:         approvalTarget,
			Detail:         fmt.Sprintf("服务器: %s (%s:%d, production=%v)\n操作: %s", sv.Name, sv.Host, sv.Port, sv.Production, approvalDetail),
			Category:       category,
			NoCache:        decision.BypassLease,
			AllowTaskGrant: !decision.BypassLease,
		})
		if aErr != nil || !approved {
			deniedCode := -1
			_ = s.RecordAudit(AuditEntry{
				ServerID:  sv.ID,
				BotID:     tc.BotID,
				SessionID: tc.SessionID,
				Command:   "[REJECTED] " + auditCmd,
				ExitCode:  &deniedCode,
			})
			if aErr != nil {
				return "", aErr
			}
			return "", fmt.Errorf("SSH 操作未获批准：%s（%s）", sv.Name, decision.Reason)
		}
		// 非生产普通命令审批通过后授予 30 分钟会话租约
		if !decision.BypassLease && toolName == "ssh_exec" && tc.SessionID != "" {
			_, _ = s.GrantLease(tc.SessionID, tc.BotID, sv.ID, "exec", DefaultLeaseTTL)
		}
	}

	res, _, execErr := s.ExecSSH(ctx, sv, remoteCmd, timeoutSec)
	exitCode := res.ExitCode
	_ = s.RecordAudit(AuditEntry{
		ServerID:  sv.ID,
		BotID:     tc.BotID,
		SessionID: tc.SessionID,
		Command:   auditCmd,
		ExitCode:  &exitCode,
	})
	if execErr != nil {
		return "", execErr
	}

	var b strings.Builder
	fmt.Fprintf(&b, "server: %s (%s:%d)\nexit_code: %d\nduration_ms: %d\n", sv.Name, sv.Host, sv.Port, res.ExitCode, res.DurationMS)
	if res.Truncated {
		b.WriteString("truncated: true (output limited to 64KB)\n")
	}
	if strings.TrimSpace(res.Stdout) != "" {
		b.WriteString("\n--- stdout ---\n")
		b.WriteString(res.Stdout)
		if !strings.HasSuffix(res.Stdout, "\n") {
			b.WriteByte('\n')
		}
	}
	if strings.TrimSpace(res.Stderr) != "" {
		b.WriteString("\n--- stderr ---\n")
		b.WriteString(res.Stderr)
		if !strings.HasSuffix(res.Stderr, "\n") {
			b.WriteByte('\n')
		}
	}
	return b.String(), nil
}
