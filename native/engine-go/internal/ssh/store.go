// SSH 服务器元数据存储：托管密钥保存在资料目录下的本机凭据文件（0600），SQLite 仅保存非敏感元数据、检测记录、租约与审计日志。
package ssh

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

// ErrInvalidHost 表示 SSH 服务器主机地址为空。
var ErrInvalidHost = errors.New("主机地址不能为空")

// ErrServerNotFound 表示未找到指定 SSH 服务器。
var ErrServerNotFound = errors.New("未找到指定的 SSH 服务器")

// ErrCredentialNotFound 表示未找到指定 SSH 凭据。
var ErrCredentialNotFound = errors.New("未找到指定的 SSH 凭据")

// CheckResult 记录最近一次 SSH 连通性测试结果与主机指纹。
type CheckResult struct {
	OK          bool   `json:"ok"`
	Message     string `json:"message"`
	Fingerprint string `json:"fingerprint,omitempty"`
	CheckedAt   string `json:"checkedAt"`
}

// Server 描述一台可供 Bot 授权的 SSH 服务器元数据。
type Server struct {
	ID           string       `json:"id"`
	Name         string       `json:"name"`
	Host         string       `json:"host"`
	Port         int          `json:"port"`
	User         string       `json:"user"`
	Production   bool         `json:"production"`
	CredentialID string       `json:"credentialId"`
	Notes        string       `json:"notes"`
	LastCheck    *CheckResult `json:"lastCheck,omitempty"`
	CreatedAt    string       `json:"createdAt"`
	UpdatedAt    string       `json:"updatedAt"`
}

// CredentialMeta 记录凭据元数据（绝不在此表保存明文私钥或密码）。
type CredentialMeta struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Kind        string `json:"kind"` // key_file | managed_key | agent | password
	Fingerprint string `json:"fingerprint"`
	StorageRef  string `json:"storageRef"`
	Mask        string `json:"mask,omitempty"`
	CreatedAt   string `json:"createdAt"`
}

// AuditEntry 记录 SSH 命令审计摘要。
type AuditEntry struct {
	ID        string `json:"id"`
	ServerID  string `json:"serverId"`
	BotID     string `json:"botId"`
	SessionID string `json:"sessionId"`
	Command   string `json:"command"`
	ExitCode  *int   `json:"exitCode,omitempty"`
	CreatedAt string `json:"createdAt"`
}

// Store 提供 SSH 服务器、凭据、租约与审计日志存储及执行能力。
type Store struct {
	db      *storage.DB
	secrets SecretBackend
}

// NewStore 创建绑定 SQLite 的 SSH 元数据存储；托管密钥默认写入资料目录下的 ssh-secrets.json（不写系统钥匙串）。
func NewStore(db *storage.DB) *Store {
	st := &Store{db: db}
	if db != nil {
		st.secrets = newLocalSecretVault(filepath.Join(db.ProfileDir(), secretsFileName))
	}
	return st
}

// SetSecretBackend 允许测试注入内存凭据后端。
func (s *Store) SetSecretBackend(backend SecretBackend) {
	if s != nil && backend != nil {
		s.secrets = backend
	}
}

// secretStore 返回当前生效的凭据后端；未显式注入时回退到资料目录下的本机文件。
func (s *Store) secretStore() SecretBackend {
	if s != nil && s.secrets != nil {
		return s.secrets
	}
	if s != nil && s.db != nil {
		return newLocalSecretVault(filepath.Join(s.db.ProfileDir(), secretsFileName))
	}
	return newLocalSecretVault("")
}

func newID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("ssh_%s", hex.EncodeToString(b[:]))
}

func newPrefixedID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("%s_%s", prefix, hex.EncodeToString(b[:]))
}

func nowISO() string { return time.Now().UTC().Format(time.RFC3339) }

// ListServers 返回全部已登记的 SSH 服务器元数据（附带最近一次检测结果）。
func (s *Store) ListServers() ([]Server, error) {
	if s == nil || s.db == nil {
		return []Server{}, nil
	}
	var out []Server
	err := s.db.WithSQL(func(conn *sql.DB) error {
		rows, err := conn.Query(`SELECT sv.id, sv.name, sv.host, sv.port, sv.user, sv.production,
			sv.credential_id, sv.notes, sv.created_at, sv.updated_at,
			ck.ok, ck.message, ck.fingerprint, ck.checked_at
			FROM ssh_servers sv
			LEFT JOIN ssh_server_checks ck ON ck.server_id = sv.id
			ORDER BY sv.production DESC, sv.name ASC`)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var sv Server
			var prod int
			var ckOK sql.NullInt64
			var ckMsg, ckFP, ckAt sql.NullString
			if err := rows.Scan(
				&sv.ID, &sv.Name, &sv.Host, &sv.Port, &sv.User, &prod,
				&sv.CredentialID, &sv.Notes, &sv.CreatedAt, &sv.UpdatedAt,
				&ckOK, &ckMsg, &ckFP, &ckAt,
			); err != nil {
				return err
			}
			sv.Production = prod != 0
			if ckAt.Valid && ckAt.String != "" {
				sv.LastCheck = &CheckResult{
					OK:          ckOK.Int64 != 0,
					Message:     ckMsg.String,
					Fingerprint: ckFP.String,
					CheckedAt:   ckAt.String,
				}
			}
			out = append(out, sv)
		}
		return rows.Err()
	})
	if out == nil {
		out = []Server{}
	}
	return out, err
}

// GetServer 按 ID 读取单个 SSH 服务器及其最近检测结果。
func (s *Store) GetServer(id string) (Server, error) {
	if s == nil || s.db == nil {
		return Server{}, ErrServerNotFound
	}
	var sv Server
	err := s.db.WithSQL(func(conn *sql.DB) error {
		var prod int
		var ckOK sql.NullInt64
		var ckMsg, ckFP, ckAt sql.NullString
		err := conn.QueryRow(`SELECT sv.id, sv.name, sv.host, sv.port, sv.user, sv.production,
			sv.credential_id, sv.notes, sv.created_at, sv.updated_at,
			ck.ok, ck.message, ck.fingerprint, ck.checked_at
			FROM ssh_servers sv
			LEFT JOIN ssh_server_checks ck ON ck.server_id = sv.id
			WHERE sv.id = ?`, strings.TrimSpace(id)).Scan(
			&sv.ID, &sv.Name, &sv.Host, &sv.Port, &sv.User, &prod,
			&sv.CredentialID, &sv.Notes, &sv.CreatedAt, &sv.UpdatedAt,
			&ckOK, &ckMsg, &ckFP, &ckAt,
		)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrServerNotFound
		}
		if err != nil {
			return err
		}
		sv.Production = prod != 0
		if ckAt.Valid && ckAt.String != "" {
			sv.LastCheck = &CheckResult{
				OK:          ckOK.Int64 != 0,
				Message:     ckMsg.String,
				Fingerprint: ckFP.String,
				CheckedAt:   ckAt.String,
			}
		}
		return nil
	})
	return sv, err
}

// SaveServerCheck 持久化指定服务器的最近一次连通性检测结果与主机指纹。
func (s *Store) SaveServerCheck(serverID string, check CheckResult) error {
	if s == nil || s.db == nil {
		return nil
	}
	if check.CheckedAt == "" {
		check.CheckedAt = nowISO()
	}
	okInt := 0
	if check.OK {
		okInt = 1
	}
	return s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`INSERT INTO ssh_server_checks (server_id, ok, message, fingerprint, checked_at)
			VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(server_id) DO UPDATE SET
				ok=excluded.ok, message=excluded.message,
				fingerprint=CASE WHEN excluded.fingerprint <> '' THEN excluded.fingerprint ELSE ssh_server_checks.fingerprint END,
				checked_at=excluded.checked_at`,
			serverID, okInt, check.Message, check.Fingerprint, check.CheckedAt)
		return err
	})
}

// UpsertServer 新增或更新 SSH 服务器元数据。
func (s *Store) UpsertServer(sv Server) (Server, error) {
	if s == nil || s.db == nil {
		return Server{}, errors.New("存储尚未就绪")
	}
	sv.Host = strings.TrimSpace(sv.Host)
	sv.Name = strings.TrimSpace(sv.Name)
	if sv.Host == "" {
		return Server{}, ErrInvalidHost
	}
	if err := ValidateHost(sv.Host); err != nil {
		return Server{}, err
	}
	if err := ValidateUser(sv.User); err != nil {
		return Server{}, err
	}
	if sv.Name == "" {
		sv.Name = sv.Host
	}
	if sv.Port <= 0 || sv.Port > 65535 {
		sv.Port = 22
	}
	now := nowISO()
	if sv.ID == "" {
		sv.ID = newID()
	}
	if sv.CreatedAt == "" {
		sv.CreatedAt = now
	}
	sv.UpdatedAt = now
	prod := 0
	if sv.Production {
		prod = 1
	}
	err := s.db.WithSQL(func(conn *sql.DB) error {
		if _, err := conn.Exec(`INSERT INTO ssh_servers (id, name, host, port, user, production, credential_id, notes, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				name=excluded.name, host=excluded.host, port=excluded.port, user=excluded.user,
				production=excluded.production, credential_id=excluded.credential_id,
				notes=excluded.notes, updated_at=excluded.updated_at`,
			sv.ID, sv.Name, sv.Host, sv.Port, sv.User, prod, sv.CredentialID, sv.Notes, sv.CreatedAt, sv.UpdatedAt); err != nil {
			return err
		}
		return conn.QueryRow(`SELECT created_at FROM ssh_servers WHERE id=?`, sv.ID).Scan(&sv.CreatedAt)
	})
	if err != nil {
		return Server{}, err
	}
	if full, gErr := s.GetServer(sv.ID); gErr == nil {
		return full, nil
	}
	return sv, nil
}

// DeleteServer 删除指定 SSH 服务器元数据及其检测记录与租约。
func (s *Store) DeleteServer(id string) error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.WithSQL(func(conn *sql.DB) error {
		_, _ = conn.Exec(`DELETE FROM ssh_server_checks WHERE server_id=?`, id)
		_, _ = conn.Exec(`DELETE FROM ssh_leases WHERE server_id=?`, id)
		_, err := conn.Exec(`DELETE FROM ssh_servers WHERE id=?`, id)
		return err
	})
}
