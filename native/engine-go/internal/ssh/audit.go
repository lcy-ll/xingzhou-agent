// SSH 审计日志与 30 分钟租约管理。
package ssh

import (
	"database/sql"
	"errors"
	"strings"
	"time"
)

// DefaultLeaseTTL 为单次 SSH exec 审批通过后的默认租约时长（30 分钟）。
const DefaultLeaseTTL = 30 * time.Minute

// Lease 描述会话维度的临时 SSH 授权租约。
type Lease struct {
	ID        string  `json:"id"`
	SessionID string  `json:"sessionId"`
	BotID     string  `json:"botId"`
	ServerID  string  `json:"serverId"`
	Level     string  `json:"level"`
	GrantedAt string  `json:"grantedAt"`
	ExpiresAt string  `json:"expiresAt"`
	RevokedAt *string `json:"revokedAt,omitempty"`
}

// RecordAudit 写入一条 SSH 审计日志（不含任何凭据明文）。
func (s *Store) RecordAudit(entry AuditEntry) error {
	if s == nil || s.db == nil {
		return nil
	}
	if entry.ID == "" {
		entry.ID = newPrefixedID("sshaud")
	}
	if entry.CreatedAt == "" {
		entry.CreatedAt = nowISO()
	}
	return s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`INSERT INTO ssh_audit_log (id, server_id, bot_id, session_id, command, exit_code, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`,
			entry.ID, entry.ServerID, entry.BotID, entry.SessionID, entry.Command, entry.ExitCode, entry.CreatedAt)
		return err
	})
}

// ListAudit 按时间倒序返回 SSH 审计日志（可选按 serverID 过滤，上限 200 条）。
func (s *Store) ListAudit(serverID string, limit int) ([]AuditEntry, error) {
	if s == nil || s.db == nil {
		return []AuditEntry{}, nil
	}
	if limit <= 0 || limit > 200 {
		limit = 200
	}
	var out []AuditEntry
	err := s.db.WithSQL(func(conn *sql.DB) error {
		var rows *sql.Rows
		var err error
		if sid := strings.TrimSpace(serverID); sid != "" {
			rows, err = conn.Query(`SELECT id, server_id, bot_id, session_id, command, exit_code, created_at
				FROM ssh_audit_log WHERE server_id = ? ORDER BY created_at DESC LIMIT ?`, sid, limit)
		} else {
			rows, err = conn.Query(`SELECT id, server_id, bot_id, session_id, command, exit_code, created_at
				FROM ssh_audit_log ORDER BY created_at DESC LIMIT ?`, limit)
		}
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var e AuditEntry
			var code sql.NullInt64
			if err := rows.Scan(&e.ID, &e.ServerID, &e.BotID, &e.SessionID, &e.Command, &code, &e.CreatedAt); err != nil {
				return err
			}
			if code.Valid {
				v := int(code.Int64)
				e.ExitCode = &v
			}
			out = append(out, e)
		}
		return rows.Err()
	})
	if out == nil {
		out = []AuditEntry{}
	}
	return out, err
}

// HasActiveLease 检查指定会话/Bot/服务器/级别是否存在未撤销且未过期的活跃租约。
func (s *Store) HasActiveLease(sessionID, botID, serverID, level string) (bool, error) {
	if s == nil || s.db == nil || strings.TrimSpace(sessionID) == "" {
		return false, nil
	}
	now := nowISO()
	var count int
	err := s.db.WithSQL(func(conn *sql.DB) error {
		return conn.QueryRow(`SELECT COUNT(1) FROM ssh_leases
			WHERE session_id = ? AND bot_id = ? AND server_id = ? AND level = ?
			AND revoked_at IS NULL AND expires_at > ?`,
			sessionID, botID, serverID, level, now).Scan(&count)
	})
	return count > 0, err
}

// GrantLease 为指定会话/Bot/服务器颁发一条临时租约（默认 30 分钟）。
func (s *Store) GrantLease(sessionID, botID, serverID, level string, ttl time.Duration) (Lease, error) {
	if s == nil || s.db == nil {
		return Lease{}, errors.New("存储尚未就绪")
	}
	if ttl <= 0 {
		ttl = DefaultLeaseTTL
	}
	now := time.Now().UTC()
	lease := Lease{
		ID:        newPrefixedID("sshlease"),
		SessionID: sessionID,
		BotID:     botID,
		ServerID:  serverID,
		Level:     level,
		GrantedAt: now.Format(time.RFC3339),
		ExpiresAt: now.Add(ttl).Format(time.RFC3339),
	}
	err := s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`INSERT INTO ssh_leases (id, session_id, bot_id, server_id, level, granted_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`,
			lease.ID, lease.SessionID, lease.BotID, lease.ServerID, lease.Level, lease.GrantedAt, lease.ExpiresAt)
		return err
	})
	return lease, err
}

// ListLeases 返回 SSH 租约列表（activeOnly=true 时仅返回未过期且未撤销的活跃租约）。
func (s *Store) ListLeases(activeOnly bool) ([]Lease, error) {
	if s == nil || s.db == nil {
		return []Lease{}, nil
	}
	now := nowISO()
	var out []Lease
	err := s.db.WithSQL(func(conn *sql.DB) error {
		var rows *sql.Rows
		var err error
		if activeOnly {
			rows, err = conn.Query(`SELECT id, session_id, bot_id, server_id, level, granted_at, expires_at, revoked_at
				FROM ssh_leases WHERE revoked_at IS NULL AND expires_at > ? ORDER BY granted_at DESC LIMIT 200`, now)
		} else {
			rows, err = conn.Query(`SELECT id, session_id, bot_id, server_id, level, granted_at, expires_at, revoked_at
				FROM ssh_leases ORDER BY granted_at DESC LIMIT 200`)
		}
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var l Lease
			var rev sql.NullString
			if err := rows.Scan(&l.ID, &l.SessionID, &l.BotID, &l.ServerID, &l.Level, &l.GrantedAt, &l.ExpiresAt, &rev); err != nil {
				return err
			}
			if rev.Valid && rev.String != "" {
				v := rev.String
				l.RevokedAt = &v
			}
			out = append(out, l)
		}
		return rows.Err()
	})
	if out == nil {
		out = []Lease{}
	}
	return out, err
}

// RevokeLease 立即撤销指定租约。
func (s *Store) RevokeLease(id string) error {
	if s == nil || s.db == nil {
		return nil
	}
	now := nowISO()
	return s.db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`UPDATE ssh_leases SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`, now, id)
		return err
	})
}
