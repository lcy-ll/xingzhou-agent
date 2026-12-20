// SSH 命令执行与连通性测试：基于系统 /usr/bin/ssh、StrictHostKeyChecking=yes 及首次指纹校验。
package ssh

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	DefaultExecTimeoutSec = 60
	MaxExecTimeoutSec     = 300
	TestTimeoutSec        = 10
	MaxOutputBytes        = 64 * 1024 // 64KB 输出截断上限
)

// ExecResult 描述一次 SSH 命令执行结果。
type ExecResult struct {
	Stdout     string `json:"stdout"`
	Stderr     string `json:"stderr"`
	ExitCode   int    `json:"exitCode"`
	Truncated  bool   `json:"truncated,omitempty"`
	DurationMS int64  `json:"durationMs"`
}

func (s *Store) knownHostsPath() string {
	if s != nil && s.db != nil && strings.TrimSpace(s.db.ProfileDir()) != "" {
		return filepath.Join(s.db.ProfileDir(), "ssh_known_hosts")
	}
	return filepath.Join(os.TempDir(), "xingzhou_ssh_known_hosts")
}

func hostKeyEntryName(host string, port int) string {
	if port > 0 && port != 22 {
		return fmt.Sprintf("[%s]:%d", host, port)
	}
	return host
}

// knownHostsHasHost 检查指定 known_hosts 文件中是否已存在目标主机条目，并返回记录的指纹。
func knownHostsHasHost(khPath, host string, port int) (bool, string) {
	f, err := os.Open(khPath)
	if err != nil {
		return false, ""
	}
	defer f.Close()
	target := hostKeyEntryName(host, port)
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		for _, h := range strings.Split(fields[0], ",") {
			if h == target {
				if raw, err := base64.StdEncoding.DecodeString(fields[2]); err == nil {
					sum := sha256.Sum256(raw)
					return true, "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
				}
				return true, ""
			}
		}
	}
	return false, ""
}

// ensureHostKey 实现首次连接记录主机指纹到独立 known_hosts 与 last_check；若指纹变化则拒绝连接。
func (s *Store) ensureHostKey(ctx context.Context, sv Server) (khPath string, fingerprint string, err error) {
	if err := ValidateHost(sv.Host); err != nil {
		return "", "", err
	}
	khPath = s.knownHostsPath()
	if err := os.MkdirAll(filepath.Dir(khPath), 0o700); err != nil {
		return "", "", err
	}
	if _, statErr := os.Stat(khPath); errors.Is(statErr, os.ErrNotExist) {
		_ = os.WriteFile(khPath, nil, 0o600)
	}

	known, knownFP := knownHostsHasHost(khPath, sv.Host, sv.Port)
	recordedFP := ""
	if sv.LastCheck != nil {
		recordedFP = strings.TrimSpace(sv.LastCheck.Fingerprint)
	}

	if known {
		if recordedFP != "" && knownFP != "" && recordedFP != knownFP {
			return khPath, knownFP, fmt.Errorf("SSH 主机指纹不匹配（已知 %s，当前 known_hosts 为 %s），已拒绝连接。如服务器已重装，请先核验指纹后重新添加服务器。", recordedFP, knownFP)
		}
		return khPath, knownFP, nil
	}

	// 首次连接：通过 ssh-keyscan 获取主机公钥并计算 SHA256 指纹
	scanCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	args := []string{"-T", "5", "-p", strconv.Itoa(sv.Port), "--", sv.Host}
	out, scanErr := exec.CommandContext(scanCtx, "/usr/bin/ssh-keyscan", args...).Output()
	if scanErr != nil || len(bytes.TrimSpace(out)) == 0 {
		return khPath, "", fmt.Errorf("无法获取服务器 %s:%d 的 SSH 主机指纹，请确认主机可达且 SSH 服务已启动", sv.Host, sv.Port)
	}

	var validLines []string
	var firstFP string
	scanner := bufio.NewScanner(bytes.NewReader(out))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		if firstFP == "" {
			if raw, dErr := base64.StdEncoding.DecodeString(fields[2]); dErr == nil {
				sum := sha256.Sum256(raw)
				firstFP = "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
			}
		}
		validLines = append(validLines, line)
	}
	if len(validLines) == 0 {
		return khPath, "", fmt.Errorf("未从服务器 %s:%d 解析到有效的 SSH 主机公钥", sv.Host, sv.Port)
	}
	if recordedFP != "" && firstFP != "" && recordedFP != firstFP {
		return khPath, firstFP, fmt.Errorf("SSH 主机指纹不匹配（上次记录 %s，本次扫描 %s），已拒绝连接！请确认不存在中间人攻击。", recordedFP, firstFP)
	}

	f, oErr := os.OpenFile(khPath, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if oErr != nil {
		return khPath, firstFP, oErr
	}
	_, _ = f.WriteString(strings.Join(validLines, "\n") + "\n")
	_ = f.Close()
	return khPath, firstFP, nil
}

type limitedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.limit <= 0 {
		return len(p), nil
	}
	rem := l.limit - l.buf.Len()
	if rem <= 0 {
		l.truncated = true
		return len(p), nil
	}
	if len(p) > rem {
		_, _ = l.buf.Write(p[:rem])
		l.truncated = true
		return len(p), nil
	}
	_, _ = l.buf.Write(p)
	return len(p), nil
}

// ExecSSH 使用系统 /usr/bin/ssh 执行单条远程命令（BatchMode=yes、ConnectTimeout=10、StrictHostKeyChecking=yes）。
func (s *Store) ExecSSH(ctx context.Context, sv Server, command string, timeoutSec int) (ExecResult, string, error) {
	if timeoutSec <= 0 {
		timeoutSec = DefaultExecTimeoutSec
	}
	if timeoutSec > MaxExecTimeoutSec {
		timeoutSec = MaxExecTimeoutSec
	}
	khPath, fp, err := s.ensureHostKey(ctx, sv)
	if err != nil {
		return ExecResult{ExitCode: -1}, fp, err
	}

	var cred CredentialMeta
	if strings.TrimSpace(sv.CredentialID) != "" {
		c, cErr := s.GetCredential(sv.CredentialID)
		if cErr != nil {
			return ExecResult{ExitCode: -1}, fp, fmt.Errorf("服务器绑定的凭据不可用: %w", cErr)
		}
		cred = c
	}
	keyPath, cleanup, kErr := s.MaterializeKey(cred)
	if kErr != nil {
		return ExecResult{ExitCode: -1}, fp, kErr
	}
	defer cleanup()

	runCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutSec)*time.Second)
	defer cancel()

	args := []string{
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=10",
		"-o", "StrictHostKeyChecking=yes",
		"-o", "UserKnownHostsFile=" + khPath,
		"-p", strconv.Itoa(sv.Port),
	}
	if keyPath != "" {
		args = append(args, "-i", keyPath, "-o", "IdentitiesOnly=yes")
	}
	if err := ValidateHost(sv.Host); err != nil {
		return ExecResult{ExitCode: -1}, fp, err
	}
	if err := ValidateUser(sv.User); err != nil {
		return ExecResult{ExitCode: -1}, fp, err
	}
	target := sv.Host
	if strings.TrimSpace(sv.User) != "" {
		target = strings.TrimSpace(sv.User) + "@" + sv.Host
	}
	args = append(args, "--", target, command)

	cmd := exec.CommandContext(runCtx, "/usr/bin/ssh", args...)
	stdoutBuf := &limitedBuffer{limit: MaxOutputBytes}
	stderrBuf := &limitedBuffer{limit: MaxOutputBytes / 2}
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	start := time.Now()
	runErr := cmd.Run()
	dur := time.Since(start).Milliseconds()

	res := ExecResult{
		Stdout:     stdoutBuf.buf.String(),
		Stderr:     stderrBuf.buf.String(),
		ExitCode:   0,
		Truncated:  stdoutBuf.truncated || stderrBuf.truncated,
		DurationMS: dur,
	}
	if runErr != nil {
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			res.ExitCode = 124
			return res, fp, fmt.Errorf("SSH 命令执行超时（%d 秒）", timeoutSec)
		}
		var exitErr *exec.ExitError
		if errors.As(runErr, &exitErr) {
			res.ExitCode = exitErr.ExitCode()
		} else {
			res.ExitCode = -1
		}
		// 若远程主机密钥发生变更，给出明确提示
		if strings.Contains(res.Stderr, "REMOTE HOST IDENTIFICATION HAS CHANGED") ||
			strings.Contains(res.Stderr, "Host key verification failed") {
			return res, fp, errors.New("SSH 主机指纹校验失败（远程主机密钥已变化或不受信任），已拒绝连接")
		}
		return res, fp, nil
	}
	return res, fp, nil
}

// TestServer 对指定 SSH 服务器执行连通性检测（echo ok，10s 超时）并将结果写回数据库。
func (s *Store) TestServer(ctx context.Context, serverID string) (CheckResult, error) {
	sv, err := s.GetServer(serverID)
	if err != nil {
		return CheckResult{}, err
	}
	res, fp, execErr := s.ExecSSH(ctx, sv, "echo ok", TestTimeoutSec)
	now := nowISO()
	check := CheckResult{
		OK:          execErr == nil && res.ExitCode == 0 && strings.Contains(res.Stdout, "ok"),
		Fingerprint: fp,
		CheckedAt:   now,
	}
	switch {
	case check.OK:
		check.Message = fmt.Sprintf("连接成功（%dms）", res.DurationMS)
	case execErr != nil:
		check.Message = execErr.Error()
	default:
		msg := strings.TrimSpace(res.Stderr)
		if msg == "" {
			msg = fmt.Sprintf("连接返回退出码 %d", res.ExitCode)
		}
		check.Message = msg
	}
	_ = s.SaveServerCheck(sv.ID, check)
	return check, nil
}
