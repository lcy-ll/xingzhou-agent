// SSH 凭据管理：通过 macOS Keychain (/usr/bin/security) 托管敏感私钥，SQLite 仅存脱敏元数据与指纹。
package ssh

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const keychainServiceName = "xingzhou-agent-ssh"

// KeychainBackend 抽象系统钥匙串读写，便于测试环境注入内存实现。
type KeychainBackend interface {
	Set(account, secret string) error
	Get(account string) (string, error)
	Delete(account string) error
}

type macOSKeychain struct{}

func (macOSKeychain) Set(account, secret string) error {
	// 先删除同名旧项（忽略不存在错误），再写入最新密钥，避免 -U 在部分环境下的交互弹窗。
	_ = exec.Command("/usr/bin/security", "delete-generic-password", "-s", keychainServiceName, "-a", account).Run()
	encoded := base64.StdEncoding.EncodeToString([]byte(secret))
	cmd := exec.Command("/usr/bin/security", "add-generic-password", "-U", "-s", keychainServiceName, "-a", account, "-w", encoded)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("写入 macOS Keychain 失败: %s", strings.TrimSpace(string(out)))
	}
	return nil
}

func (macOSKeychain) Get(account string) (string, error) {
	cmd := exec.Command("/usr/bin/security", "find-generic-password", "-s", keychainServiceName, "-a", account, "-w")
	out, err := cmd.Output()
	if err != nil {
		return "", errors.New("无法从 macOS Keychain 读取 SSH 凭据")
	}
	raw := strings.TrimSpace(string(out))
	if decoded, dErr := base64.StdEncoding.DecodeString(raw); dErr == nil {
		return string(decoded), nil
	}
	return raw, nil
}

func (macOSKeychain) Delete(account string) error {
	_ = exec.Command("/usr/bin/security", "delete-generic-password", "-s", keychainServiceName, "-a", account).Run()
	return nil
}

// CreateCredentialInput 描述新增 SSH 凭据的输入参数（明文私钥仅在内存短暂停留，绝不写入 SQLite 或返回前端）。
type CreateCredentialInput struct {
	Label      string `json:"label"`
	Kind       string `json:"kind"` // key_file | managed_key | agent | password
	KeyPath    string `json:"keyPath,omitempty"`
	PrivateKey string `json:"privateKey,omitempty"`
	Password   string `json:"password,omitempty"`
}

func expandHomePath(p string) string {
	p = strings.TrimSpace(p)
	if strings.HasPrefix(p, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, p[2:])
		}
	}
	return p
}

// MaskCredential 生成脱敏摘要，绝不包含私钥正文或密码明文。
func MaskCredential(kind, fingerprint, storageRef string) string {
	switch kind {
	case "key_file":
		base := filepath.Base(storageRef)
		if fingerprint != "" {
			return fmt.Sprintf("%s (%s)", base, shortFingerprint(fingerprint))
		}
		return base
	case "managed_key":
		if fingerprint != "" {
			return fmt.Sprintf("Keychain 托管私钥 (%s)", shortFingerprint(fingerprint))
		}
		return "Keychain 托管私钥"
	case "agent":
		return "系统 ssh-agent"
	case "password":
		return "Keychain 托管密码 (••••••)"
	default:
		return shortFingerprint(fingerprint)
	}
}

func shortFingerprint(fp string) string {
	fp = strings.TrimSpace(fp)
	if len(fp) <= 22 {
		return fp
	}
	return fp[:14] + "…" + fp[len(fp)-6:]
}

func fingerprintKeyFile(path string) string {
	if out, err := exec.Command("/usr/bin/ssh-keygen", "-lf", path).Output(); err == nil {
		fields := strings.Fields(string(out))
		if len(fields) >= 2 {
			return fields[1]
		}
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(data)
	return "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
}

func fingerprintPrivateKeyMaterial(pem string) string {
	tmp, err := os.CreateTemp("", "xingzhou-ssh-fp-*")
	if err == nil {
		name := tmp.Name()
		_ = os.Chmod(name, 0o600)
		_, _ = tmp.WriteString(pem)
		_ = tmp.Close()
		defer os.Remove(name)
		if out, kErr := exec.Command("/usr/bin/ssh-keygen", "-lf", name).Output(); kErr == nil {
			fields := strings.Fields(string(out))
			if len(fields) >= 2 {
				return fields[1]
			}
		}
	}
	sum := sha256.Sum256([]byte(strings.TrimSpace(pem)))
	return "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
}

// CreateCredential 校验并持久化 SSH 凭据：私钥仅写入 Keychain 或引用本地受限路径，返回脱敏元数据。
func (s *Store) CreateCredential(in CreateCredentialInput) (CredentialMeta, error) {
	if s == nil || s.db == nil {
		return CredentialMeta{}, errors.New("存储尚未就绪")
	}
	label := strings.TrimSpace(in.Label)
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if kind == "" {
		kind = "key_file"
	}
	if label == "" {
		return CredentialMeta{}, errors.New("凭据名称不能为空")
	}
	id := newPrefixedID("sshcred")
	now := nowISO()

	var fingerprint, storageRef string
	switch kind {
	case "key_file":
		keyPath := expandHomePath(in.KeyPath)
		if keyPath == "" {
			return CredentialMeta{}, errors.New("请提供本地私钥文件路径")
		}
		absPath, err := filepath.Abs(keyPath)
		if err != nil {
			return CredentialMeta{}, fmt.Errorf("私钥路径无效: %w", err)
		}
		info, err := os.Stat(absPath)
		if err != nil {
			return CredentialMeta{}, fmt.Errorf("私钥文件不存在或无法读取: %s", absPath)
		}
		if info.IsDir() {
			return CredentialMeta{}, errors.New("私钥路径不能是目录")
		}
		if mode := info.Mode().Perm(); mode&0o077 != 0 {
			return CredentialMeta{}, fmt.Errorf("私钥文件权限过宽 (%04o)，请先执行 chmod 600 %s", mode, absPath)
		}
		storageRef = absPath
		fingerprint = fingerprintKeyFile(absPath)

	case "managed_key":
		pem := strings.TrimSpace(in.PrivateKey)
		if pem == "" {
			return CredentialMeta{}, errors.New("私钥内容不能为空")
		}
		if !strings.Contains(pem, "PRIVATE KEY") {
			return CredentialMeta{}, errors.New("私钥格式无效，请粘贴 PEM/OpenSSH 私钥正文")
		}
		if !strings.HasSuffix(pem, "\n") {
			pem += "\n"
		}
		kc := s.keychain
		if kc == nil {
			kc = macOSKeychain{}
		}
		if err := kc.Set(id, pem); err != nil {
			return CredentialMeta{}, err
		}
		storageRef = fmt.Sprintf("keychain:%s:%s", keychainServiceName, id)
		fingerprint = fingerprintPrivateKeyMaterial(pem)

	case "agent":
		storageRef = "ssh-agent"
		fingerprint = "ssh-agent"

	case "password":
		pw := in.Password
		if strings.TrimSpace(pw) == "" {
			return CredentialMeta{}, errors.New("密码不能为空")
		}
		kc := s.keychain
		if kc == nil {
			kc = macOSKeychain{}
		}
		if err := kc.Set(id, pw); err != nil {
			return CredentialMeta{}, err
		}
		storageRef = fmt.Sprintf("keychain:%s:%s", keychainServiceName, id)
		sum := sha256.Sum256([]byte(id + ":" + now))
		fingerprint = "PW:" + base64.RawStdEncoding.EncodeToString(sum[:8])

	default:
		return CredentialMeta{}, fmt.Errorf("不支持的凭据类型: %s", kind)
	}

	meta := CredentialMeta{
		ID:          id,
		Label:       label,
		Kind:        kind,
		Fingerprint: fingerprint,
		StorageRef:  storageRef,
		Mask:        MaskCredential(kind, fingerprint, storageRef),
		CreatedAt:   now,
	}
	err := s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`INSERT INTO ssh_credentials (id, label, kind, fingerprint, storage_ref, created_at)
			VALUES (?, ?, ?, ?, ?, ?)`,
			meta.ID, meta.Label, meta.Kind, meta.Fingerprint, meta.StorageRef, meta.CreatedAt)
		return err
	})
	if err != nil {
		if strings.HasPrefix(storageRef, "keychain:") {
			// 统一使用实际写入的钥匙串后端回滚，避免默认后端写入后清理条件漏判产生孤儿项。
			kc := s.keychain
			if kc == nil {
				kc = macOSKeychain{}
			}
			_ = kc.Delete(id)
		}
		return CredentialMeta{}, err
	}
	return meta, nil
}

// ListCredentials 返回所有 SSH 凭据的脱敏元数据列表。
func (s *Store) ListCredentials() ([]CredentialMeta, error) {
	if s == nil || s.db == nil {
		return []CredentialMeta{}, nil
	}
	var out []CredentialMeta
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT id, label, kind, fingerprint, storage_ref, created_at
			FROM ssh_credentials ORDER BY created_at DESC`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var c CredentialMeta
			if err := rows.Scan(&c.ID, &c.Label, &c.Kind, &c.Fingerprint, &c.StorageRef, &c.CreatedAt); err != nil {
				return err
			}
			c.Mask = MaskCredential(c.Kind, c.Fingerprint, c.StorageRef)
			out = append(out, c)
		}
		return rows.Err()
	})
	if out == nil {
		out = []CredentialMeta{}
	}
	return out, err
}

// GetCredential 按 ID 读取单条凭据元数据。
func (s *Store) GetCredential(id string) (CredentialMeta, error) {
	if s == nil || s.db == nil {
		return CredentialMeta{}, ErrCredentialNotFound
	}
	var c CredentialMeta
	err := s.db.WithSQL(func(conn *sql.DB) error {
		err := conn.QueryRow(`SELECT id, label, kind, fingerprint, storage_ref, created_at
			FROM ssh_credentials WHERE id = ?`, strings.TrimSpace(id)).
			Scan(&c.ID, &c.Label, &c.Kind, &c.Fingerprint, &c.StorageRef, &c.CreatedAt)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrCredentialNotFound
		}
		return err
	})
	if err != nil {
		return CredentialMeta{}, err
	}
	c.Mask = MaskCredential(c.Kind, c.Fingerprint, c.StorageRef)
	return c, nil
}

// DeleteCredential 删除指定凭据（若是 Keychain 托管凭据，同时从 Keychain 移除）。
func (s *Store) DeleteCredential(id string) error {
	if s == nil || s.db == nil {
		return nil
	}
	cred, err := s.GetCredential(id)
	if err == nil && strings.HasPrefix(cred.StorageRef, "keychain:") {
		kc := s.keychain
		if kc == nil {
			kc = macOSKeychain{}
		}
		_ = kc.Delete(cred.ID)
	}
	return s.db.WithSQL(func(conn *sql.DB) error {
		_, _ = conn.Exec(`UPDATE ssh_servers SET credential_id='' WHERE credential_id=?`, id)
		_, err := conn.Exec(`DELETE FROM ssh_credentials WHERE id=?`, id)
		return err
	})
}

// MaterializeKey 为 ssh 执行准备私钥文件：key_file 直接返回路径，managed_key 从 Keychain 写入 0600 临时文件并在清理时覆写删除。
func (s *Store) MaterializeKey(cred CredentialMeta) (keyPath string, cleanup func(), err error) {
	noop := func() {}
	switch cred.Kind {
	case "agent", "":
		return "", noop, nil
	case "key_file":
		if _, statErr := os.Stat(cred.StorageRef); statErr != nil {
			return "", noop, fmt.Errorf("本地私钥文件不存在: %s", cred.StorageRef)
		}
		return cred.StorageRef, noop, nil
	case "managed_key":
		kc := s.keychain
		if kc == nil {
			kc = macOSKeychain{}
		}
		secret, gErr := kc.Get(cred.ID)
		if gErr != nil {
			return "", noop, gErr
		}
		tmp, cErr := os.CreateTemp("", "xingzhou-ssh-key-*")
		if cErr != nil {
			return "", noop, fmt.Errorf("创建临时密钥文件失败: %w", cErr)
		}
		name := tmp.Name()
		if err := os.Chmod(name, 0o600); err != nil {
			_ = tmp.Close()
			_ = os.Remove(name)
			return "", noop, err
		}
		if _, err := tmp.WriteString(secret); err != nil {
			_ = tmp.Close()
			_ = os.Remove(name)
			return "", noop, err
		}
		_ = tmp.Close()
		clean := func() {
			if f, oErr := os.OpenFile(name, os.O_WRONLY, 0o600); oErr == nil {
				_, _ = f.Write(bytes.Repeat([]byte{0}, len(secret)))
				_ = f.Close()
			}
			_ = os.Remove(name)
		}
		return name, clean, nil
	case "password":
		return "", noop, errors.New("BatchMode 模式下不支持交互式密码认证，请改用私钥或 ssh-agent")
	default:
		return "", noop, fmt.Errorf("不支持的凭据类型: %s", cred.Kind)
	}
}
