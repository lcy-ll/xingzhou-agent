// SSH 凭据密钥的本机存储：托管私钥/密码写入资料目录下的 ssh-secrets.json（0600，原子替换），不写入系统钥匙串。
package ssh

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const secretsFileName = "ssh-secrets.json"

// SecretBackend 抽象 SSH 凭据密钥的读写后端，测试可注入内存实现。
type SecretBackend interface {
	Set(account, secret string) error
	Get(account string) (string, error)
	Delete(account string) error
}

type secretsFile struct {
	Version   int               `json:"version"`
	UpdatedAt string            `json:"updatedAt,omitempty"`
	Secrets   map[string]string `json:"secrets"` // 凭据 ID -> base64(私钥/密码)
}

// localSecretVault 把密钥保存在本机资料目录的单个 JSON 文件中，文件权限固定 0600 且原子写入。
type localSecretVault struct {
	path string
	mu   sync.Mutex
}

func newLocalSecretVault(path string) *localSecretVault {
	return &localSecretVault{path: path}
}

func (v *localSecretVault) loadLocked() (*secretsFile, error) {
	if v.path == "" {
		return nil, errors.New("SSH 凭据文件路径为空")
	}
	out := &secretsFile{Version: 1, Secrets: map[string]string{}}
	raw, err := os.ReadFile(v.path)
	if errors.Is(err, os.ErrNotExist) {
		return out, nil
	}
	if err != nil {
		return nil, fmt.Errorf("读取本机 SSH 凭据文件失败: %w", err)
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		return out, nil
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return nil, fmt.Errorf("本机 SSH 凭据文件格式损坏: %w", err)
	}
	if out.Secrets == nil {
		out.Secrets = map[string]string{}
	}
	return out, nil
}

func (v *localSecretVault) saveLocked(f *secretsFile) error {
	dir := filepath.Dir(v.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("创建 SSH 凭据目录失败: %w", err)
	}
	f.Version = 1
	f.UpdatedAt = time.Now().UTC().Format(time.RFC3339)
	data, err := json.MarshalIndent(f, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".ssh-secrets-*")
	if err != nil {
		return fmt.Errorf("创建 SSH 凭据临时文件失败: %w", err)
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("写入 SSH 凭据文件失败: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, v.path); err != nil {
		return fmt.Errorf("保存 SSH 凭据文件失败: %w", err)
	}
	cleanup = false
	return nil
}

// Set 保存指定凭据 ID 的密钥（base64 编码后写入 JSON 文件）。
func (v *localSecretVault) Set(account, secret string) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	f, err := v.loadLocked()
	if err != nil {
		return err
	}
	f.Secrets[account] = base64.StdEncoding.EncodeToString([]byte(secret))
	return v.saveLocked(f)
}

// Get 读取并解码指定凭据 ID 的密钥。
func (v *localSecretVault) Get(account string) (string, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	f, err := v.loadLocked()
	if err != nil {
		return "", err
	}
	raw, ok := f.Secrets[account]
	if !ok {
		return "", errors.New("本机凭据文件中未找到该密钥，请重新创建凭据")
	}
	decoded, err := base64.StdEncoding.DecodeString(raw)
	if err != nil {
		return "", fmt.Errorf("本机 SSH 凭据内容损坏: %w", err)
	}
	return string(decoded), nil
}

// Delete 删除指定凭据 ID 的密钥；条目不存在时视为成功。
func (v *localSecretVault) Delete(account string) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	f, err := v.loadLocked()
	if err != nil {
		return err
	}
	if _, ok := f.Secrets[account]; !ok {
		return nil
	}
	delete(f.Secrets, account)
	return v.saveLocked(f)
}
