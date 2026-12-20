package ssh

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

type memKeychain struct {
	data map[string]string
}

func (m *memKeychain) Set(account, secret string) error {
	if m.data == nil {
		m.data = map[string]string{}
	}
	m.data[account] = secret
	return nil
}

func (m *memKeychain) Get(account string) (string, error) {
	v, ok := m.data[account]
	if !ok {
		return "", errors.New("not found")
	}
	return v, nil
}

func (m *memKeychain) Delete(account string) error {
	delete(m.data, account)
	return nil
}

func openTestSSHStore(t *testing.T) *Store {
	t.Helper()
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatalf("open db: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	st := NewStore(db)
	st.SetSecretBackend(&memKeychain{data: map[string]string{}})
	return st
}

func TestHighRiskCommandAndPolicy(t *testing.T) {
	risky := []string{
		"rm -rf /var/log/app",
		"sudo mkfs.ext4 /dev/sdb1",
		"dd if=/dev/zero of=/dev/sda bs=1M",
		"systemctl stop nginx",
		"kill -9 1234",
		"chmod -R 777 /srv",
		"docker system prune -af",
		"truncate -s 0 /var/log/syslog",
		"echo x > /dev/sda",
		"reboot",
	}
	for _, cmd := range risky {
		if ok, _ := HighRiskCommand(cmd); !ok {
			t.Errorf("expected high-risk detection for %q", cmd)
		}
	}
	if ok, _ := HighRiskCommand("ls -la /var/log && uptime"); ok {
		t.Errorf("did not expect high-risk detection for benign command")
	}

	dev := Server{ID: "s1", Name: "dev", Host: "10.0.0.1", Production: false}
	prod := Server{ID: "s2", Name: "prod", Host: "10.0.0.2", Production: true}

	if d := EvaluatePolicy(dev, "read", "ssh_exec", "uptime"); d.Allowed {
		t.Errorf("read grant must not allow ssh_exec")
	}
	if d := EvaluatePolicy(dev, "read", "ssh_read_file", ""); !d.Allowed || d.NeedsApproval {
		t.Errorf("read grant on dev ssh_read_file should be allowed without approval")
	}
	if d := EvaluatePolicy(prod, "read", "ssh_read_file", ""); !d.Allowed || !d.NeedsApproval || !d.BypassLease {
		t.Errorf("production server read must require approval and bypass lease")
	}
	if d := EvaluatePolicy(dev, "exec", "ssh_exec", "rm -rf /tmp/x"); !d.NeedsApproval || !d.BypassLease {
		t.Errorf("high-risk command must require approval and bypass lease")
	}
	if d := EvaluatePolicy(dev, "exec", "ssh_exec", "uptime"); !d.Allowed || !d.NeedsApproval || d.BypassLease {
		t.Errorf("non-prod normal exec should allow lease after initial approval")
	}
}

func TestParseSSHConfigSkipsWildcards(t *testing.T) {
	raw := `
# comment
Host *
  ServerAliveInterval 60

Host *.internal
  User ops

Host prod-api
  HostName 10.1.2.3
  User deploy
  Port 2222
  IdentityFile ~/.ssh/id_prod

Host staging-box
  HostName 10.1.2.4
  User ubuntu
`
	hosts, skipped, err := ParseSSHConfig(strings.NewReader(raw))
	if err != nil {
		t.Fatalf("ParseSSHConfig: %v", err)
	}
	if skipped != 2 {
		t.Fatalf("expected 2 skipped wildcard entries, got %d", skipped)
	}
	if len(hosts) != 2 {
		t.Fatalf("expected 2 parsed hosts, got %d", len(hosts))
	}
	if hosts[0].Alias != "prod-api" || hosts[0].HostName != "10.1.2.3" || hosts[0].Port != 2222 || hosts[0].User != "deploy" {
		t.Fatalf("unexpected first host: %+v", hosts[0])
	}
	if hosts[1].Alias != "staging-box" || hosts[1].Port != 22 {
		t.Fatalf("unexpected second host: %+v", hosts[1])
	}
}

func TestCredentialsNoPlaintextAndPermissions(t *testing.T) {
	st := openTestSSHStore(t)

	// managed_key: 私钥仅写入本机凭据文件，返回的 JSON 和 SQLite 绝不包含明文
	secretPEM := "-----BEGIN OPENSSH PRIVATE KEY-----\nSUPER_SECRET_MATERIAL_DO_NOT_LEAK\n-----END OPENSSH PRIVATE KEY-----\n"
	cred, err := st.CreateCredential(CreateCredentialInput{
		Label:      "托管测试私钥",
		Kind:       "managed_key",
		PrivateKey: secretPEM,
	})
	if err != nil {
		t.Fatalf("CreateCredential managed_key: %v", err)
	}
	rawJSON, _ := json.Marshal(cred)
	if strings.Contains(string(rawJSON), "SUPER_SECRET_MATERIAL") {
		t.Fatalf("credential JSON leaked plaintext secret: %s", string(rawJSON))
	}
	if cred.Fingerprint == "" || cred.Mask == "" {
		t.Fatalf("expected fingerprint and mask to be populated: %+v", cred)
	}

	// key_file: 0644 权限应被拒绝，0600 应通过
	tmpDir := t.TempDir()
	badKey := filepath.Join(tmpDir, "bad_key")
	_ = os.WriteFile(badKey, []byte("dummy"), 0o644)
	if _, err := st.CreateCredential(CreateCredentialInput{
		Label:   "权限过宽",
		Kind:    "key_file",
		KeyPath: badKey,
	}); err == nil {
		t.Fatalf("expected 0644 key_file to be rejected")
	}

	goodKey := filepath.Join(tmpDir, "good_key")
	_ = os.WriteFile(goodKey, []byte("dummy"), 0o600)
	kf, err := st.CreateCredential(CreateCredentialInput{
		Label:   "安全私钥",
		Kind:    "key_file",
		KeyPath: goodKey,
	})
	if err != nil {
		t.Fatalf("expected 0600 key_file to succeed: %v", err)
	}
	if kf.Kind != "key_file" {
		t.Fatalf("unexpected kind: %s", kf.Kind)
	}
}

func TestAuditAndLeaseLifecycle(t *testing.T) {
	st := openTestSSHStore(t)

	code := 0
	if err := st.RecordAudit(AuditEntry{
		ServerID:  "srv_1",
		BotID:     "bot_1",
		SessionID: "sess_1",
		Command:   "uptime",
		ExitCode:  &code,
	}); err != nil {
		t.Fatalf("RecordAudit: %v", err)
	}
	entries, err := st.ListAudit("srv_1", 10)
	if err != nil || len(entries) != 1 || entries[0].Command != "uptime" {
		t.Fatalf("unexpected audit entries: %+v err=%v", entries, err)
	}

	active, err := st.HasActiveLease("sess_1", "bot_1", "srv_1", "exec")
	if err != nil || active {
		t.Fatalf("expected no active lease initially")
	}
	lease, err := st.GrantLease("sess_1", "bot_1", "srv_1", "exec", 30*time.Minute)
	if err != nil {
		t.Fatalf("GrantLease: %v", err)
	}
	active, err = st.HasActiveLease("sess_1", "bot_1", "srv_1", "exec")
	if err != nil || !active {
		t.Fatalf("expected active lease after grant")
	}
	if err := st.RevokeLease(lease.ID); err != nil {
		t.Fatalf("RevokeLease: %v", err)
	}
	active, err = st.HasActiveLease("sess_1", "bot_1", "srv_1", "exec")
	if err != nil || active {
		t.Fatalf("expected lease to be inactive after revoke")
	}
}

func TestExecuteToolGrantsAndApprovalAudit(t *testing.T) {
	st := openTestSSHStore(t)
	sv, err := st.UpsertServer(Server{
		Name:       "prod-web",
		Host:       "127.0.0.1",
		Port:       22,
		User:       "root",
		Production: true,
	})
	if err != nil {
		t.Fatalf("UpsertServer: %v", err)
	}

	// read 授权调用 ssh_exec 应直接拒绝并写审计日志
	_, err = st.ExecuteTool(context.Background(), ToolContext{
		BotID:     "bot_a",
		SessionID: "sess_a",
		Grants:    []BotGrant{{ServerID: sv.ID, Level: "read"}},
	}, "ssh_exec", map[string]any{"server_id": sv.ID, "command": "uptime"})
	if err == nil {
		t.Fatalf("expected ssh_exec to be denied under read grant")
	}

	// prod 服务器 exec 必须走 Approve 且 NoCache=true
	calledApprove := false
	_, err = st.ExecuteTool(context.Background(), ToolContext{
		BotID:     "bot_a",
		SessionID: "sess_a",
		Grants:    []BotGrant{{ServerID: sv.ID, Level: "exec"}},
		Approve: func(_ context.Context, req task.ApprovalRequest) (bool, error) {
			calledApprove = true
			if !req.NoCache || req.Category != "ssh_production" {
				t.Errorf("expected production approval with NoCache=true, got %+v", req)
			}
			return false, nil
		},
	}, "ssh_exec", map[string]any{"server_id": sv.ID, "command": "uptime"})
	if err == nil || !calledApprove {
		t.Fatalf("expected approval callback to be invoked and reject execution")
	}

	audits, err := st.ListAudit(sv.ID, 10)
	if err != nil || len(audits) < 2 {
		t.Fatalf("expected audit records for denied and rejected attempts, got %d", len(audits))
	}
}

func TestValidateTargetsAndPlanOnlyGuard(t *testing.T) {
	for _, bad := range []string{"-oProxyCommand=id", "host name", "host;rm -rf /", "--option", "a\nb"} {
		if ValidateHost(bad) == nil {
			t.Fatalf("非法主机 %q 应被拒绝", bad)
		}
	}
	for _, good := range []string{"example.com", "10.0.0.8", "2001:db8::1", "[2001:db8::1]", "prod-api.internal"} {
		if err := ValidateHost(good); err != nil {
			t.Fatalf("合法主机 %q 不应被拒绝: %v", good, err)
		}
	}
	if ValidateUser("") != nil || ValidateUser("deploy") != nil {
		t.Fatalf("空用户名与普通用户名应合法")
	}
	for _, bad := range []string{"-x", "root@host", "bad user"} {
		if ValidateUser(bad) == nil {
			t.Fatalf("非法用户名 %q 应被拒绝", bad)
		}
	}

	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store := NewStore(db)
	store.SetSecretBackend(&memKeychain{})
	if _, err := store.UpsertServer(Server{Name: "bad", Host: "-oProxyCommand=id"}); !errors.Is(err, ErrInvalidTarget) {
		t.Fatalf("UpsertServer 应拒绝注入型主机，实际: %v", err)
	}
	if _, err := store.UpsertServer(Server{Name: "bad", Host: "example.com", User: "-oX"}); !errors.Is(err, ErrInvalidTarget) {
		t.Fatalf("UpsertServer 应拒绝注入型用户名，实际: %v", err)
	}

	// 只读模式（PlanOnly）下即便有 exec 授权也必须拒绝 ssh_exec，且不依赖服务器存在
	out, err := store.ExecuteTool(context.Background(), ToolContext{
		BotID: "b1", SessionID: "s1", PlanOnly: true,
		Grants: []BotGrant{{ServerID: "*", Level: "exec"}},
	}, "ssh_exec", map[string]any{"server_id": "any", "command": "id"})
	if err == nil || out != "" || !strings.Contains(err.Error(), "PlanOnly") {
		t.Fatalf("PlanOnly 应拒绝 ssh_exec，实际 out=%q err=%v", out, err)
	}
}

func TestCredentialsUseLocalVaultFileNotSystemKeychain(t *testing.T) {
	profileDir := filepath.Join(t.TempDir(), "profile")
	db, err := storage.Open(profileDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store := NewStore(db) // 不注入内存后端：走默认的本机凭据文件

	pem := "-----BEGIN OPENSSH PRIVATE KEY-----\nLOCAL_VAULT_SECRET_MATERIAL\n-----END OPENSSH PRIVATE KEY-----\n"
	cred, err := store.CreateCredential(CreateCredentialInput{
		Label:      "本机托管私钥",
		Kind:       "managed_key",
		PrivateKey: pem,
	})
	if err != nil {
		t.Fatalf("CreateCredential 失败: %v", err)
	}
	if !strings.HasPrefix(cred.StorageRef, "local:") {
		t.Fatalf("storageRef 应为 local: 前缀，实际 %q", cred.StorageRef)
	}
	if strings.Contains(cred.Mask, "Keychain") || strings.Contains(cred.Mask, "钥匙串") {
		t.Fatalf("脱敏摘要不应再提及系统钥匙串: %q", cred.Mask)
	}

	secretFile := filepath.Join(profileDir, secretsFileName)
	info, err := os.Stat(secretFile)
	if err != nil {
		t.Fatalf("默认凭据文件应创建在资料目录: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("ssh-secrets.json 权限应为 0600，实际 %04o", info.Mode().Perm())
	}

	// SQLite 中只保存元数据，不应出现私钥正文或编码串
	var storageRef string
	if err := db.WithSQL(func(conn *sql.DB) error {
		return conn.QueryRow(`SELECT storage_ref FROM ssh_credentials WHERE id=?`, cred.ID).Scan(&storageRef)
	}); err != nil {
		t.Fatalf("读取元数据失败: %v", err)
	}
	if strings.Contains(storageRef, "PRIVATE KEY") || strings.Contains(storageRef, "LOCAL_VAULT_SECRET") {
		t.Fatalf("SQLite 不应保存私钥内容: %q", storageRef)
	}

	// 执行时能从凭据文件还原出私钥并写入 0600 临时文件
	keyPath, cleanup, err := store.MaterializeKey(cred)
	if err != nil {
		t.Fatalf("MaterializeKey 失败: %v", err)
	}
	keyInfo, err := os.Stat(keyPath)
	if err != nil || keyInfo.Mode().Perm() != 0o600 {
		t.Fatalf("临时私钥文件应为 0600: %v", err)
	}
	got, _ := os.ReadFile(keyPath)
	if !strings.Contains(string(got), "LOCAL_VAULT_SECRET_MATERIAL") {
		t.Fatalf("临时私钥内容不符: %q", string(got))
	}
	cleanup()
	if _, statErr := os.Stat(keyPath); !os.IsNotExist(statErr) {
		t.Fatalf("cleanup 应删除临时私钥文件")
	}

	// 删除凭据后凭据文件中的密钥条目应被清理
	if err := store.DeleteCredential(cred.ID); err != nil {
		t.Fatalf("DeleteCredential 失败: %v", err)
	}
	raw, err := os.ReadFile(secretFile)
	if err != nil {
		t.Fatalf("读取凭据文件失败: %v", err)
	}
	var file secretsFile
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("凭据文件格式异常: %v", err)
	}
	if _, exists := file.Secrets[cred.ID]; exists {
		t.Fatalf("删除凭据后凭据文件仍保留该条目")
	}
}
