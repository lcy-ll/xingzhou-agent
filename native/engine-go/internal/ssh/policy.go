// SSH 安全策略与高危命令拦截：区分 read/exec 授权、production 服务器及高危命令审批门槛。
package ssh

import (
	"regexp"
	"strings"
)

type highRiskRule struct {
	name    string
	pattern *regexp.Regexp
}

var highRiskRules = []highRiskRule{
	{name: "递归强制删除 (rm -rf)", pattern: regexp.MustCompile(`(?i)\brm\s+(-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)`)},
	{name: "格式化文件系统 (mkfs)", pattern: regexp.MustCompile(`(?i)\bmkfs(\.[a-z0-9_+-]+)?\b`)},
	{name: "底层块写入 (dd)", pattern: regexp.MustCompile(`(?i)\bdd\s+.*\bof=`)},
	{name: "关机或重启 (shutdown/reboot/poweroff/halt)", pattern: regexp.MustCompile(`(?i)\b(shutdown|reboot|poweroff|halt|init\s+[06])\b`)},
	{name: "停止或禁用系统服务 (systemctl stop/disable)", pattern: regexp.MustCompile(`(?i)\bsystemctl\s+(stop|disable|mask|poweroff|reboot)\b`)},
	{name: "强制终止进程 (kill -9 / killall)", pattern: regexp.MustCompile(`(?i)\b(kill\s+-9|kill\s+-SIGKILL|killall|pkill\s+-9)\b`)},
	{name: "全局开放权限 (chmod -R 777)", pattern: regexp.MustCompile(`(?i)\bchmod\s+(-[a-zA-Z]*R[a-zA-Z]*\s+)?0?777\b`)},
	{name: "清空容器资源 (docker system prune)", pattern: regexp.MustCompile(`(?i)\bdocker\s+(system|volume|image)\s+prune\b`)},
	{name: "截断文件 (truncate)", pattern: regexp.MustCompile(`(?i)\btruncate\b`)},
	{name: "直写块设备 (> /dev/sd|nvme|disk)", pattern: regexp.MustCompile(`(?i)>\s*/dev/(sd[a-z]|nvme\d|hd[a-z]|vd[a-z]|disk\d)`)},
	{name: "清空防火墙或磁盘分区 (iptables -F / fdisk / parted)", pattern: regexp.MustCompile(`(?i)\b(iptables\s+-F|ufw\s+disable|fdisk|parted|wipefs)\b`)},
	{name: "远程脚本管道执行 (curl/wget | sh)", pattern: regexp.MustCompile(`(?i)\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(sh|bash|zsh)\b`)},
	{name: "Fork 炸弹", pattern: regexp.MustCompile(`:\(\)\s*\{`)},
}

// HighRiskCommand 检查远程命令是否命中高危黑名单，返回命中状态与中文原因说明。
func HighRiskCommand(command string) (bool, string) {
	cmd := strings.TrimSpace(command)
	if cmd == "" {
		return false, ""
	}
	for _, r := range highRiskRules {
		if r.pattern.MatchString(cmd) {
			return true, r.name
		}
	}
	return false, ""
}

// PolicyDecision 描述某次 SSH 工具调用的权限与审批判定结果。
type PolicyDecision struct {
	Allowed        bool
	NeedsApproval  bool
	BypassLease    bool // production 服务器或高危命令每次均需人工审批，不得复用租约
	Reason         string
	HighRiskReason string
}

// EvaluatePolicy 根据服务器属性、Bot 授权级别与具体工具/命令判定是否放行或需要审批。
func EvaluatePolicy(server Server, grantLevel string, toolName string, command string) PolicyDecision {
	level := strings.ToLower(strings.TrimSpace(grantLevel))
	if level != "read" && level != "exec" {
		return PolicyDecision{
			Allowed: false,
			Reason:  "该 Bot 未获授权访问此 SSH 服务器",
		}
	}

	switch toolName {
	case "ssh_list_servers":
		return PolicyDecision{Allowed: true}
	case "ssh_read_file", "ssh_list_ports":
		if server.Production {
			return PolicyDecision{
				Allowed:       true,
				NeedsApproval: true,
				BypassLease:   true,
				Reason:        "目标为生产环境服务器，需要人工确认",
			}
		}
		return PolicyDecision{Allowed: true}
	case "ssh_exec":
		if level != "exec" {
			return PolicyDecision{
				Allowed: false,
				Reason:  "该 Bot 对此 SSH 服务器仅有只读 (read) 授权，无法执行远程命令",
			}
		}
		highRisk, hrReason := HighRiskCommand(command)
		if server.Production || highRisk {
			reason := "目标为生产环境服务器，执行命令需要人工审批"
			if highRisk && server.Production {
				reason = "生产环境服务器且命中高危命令（" + hrReason + "），必须人工审批"
			} else if highRisk {
				reason = "命中高危命令（" + hrReason + "），必须人工审批"
			}
			return PolicyDecision{
				Allowed:        true,
				NeedsApproval:  true,
				BypassLease:    true,
				Reason:         reason,
				HighRiskReason: hrReason,
			}
		}
		return PolicyDecision{
			Allowed:       true,
			NeedsApproval: true, // 非生产普通命令若无活跃租约则审批一次并颁发 30 分钟租约
			BypassLease:   false,
			Reason:        "首次在该会话中执行远程命令，审批通过后将授予 30 分钟租约",
		}
	default:
		return PolicyDecision{Allowed: false, Reason: "未知的 SSH 工具: " + toolName}
	}
}
