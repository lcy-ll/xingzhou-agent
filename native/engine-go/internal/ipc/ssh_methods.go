// SSH 扩展 IPC 方法：凭据托管、~/.ssh/config 导入、连通性检测、审计日志与租约管理。
package ipc

import (
	"context"
	"time"

	"xingzhou-agent/native/engine-go/internal/ssh"
	"xingzhou-agent/native/engine-go/internal/task"
)

func (s *Server) dispatchSSH(req request) (any, bool, error) {
	switch req.Method {
	case "ssh.credentials.list":
		if s.stores == nil || s.stores.SSH == nil {
			return []ssh.CredentialMeta{}, true, nil
		}
		items, err := s.stores.SSH.ListCredentials()
		return items, true, mapBotErr(err)

	case "ssh.credentials.create":
		p, err := params[ssh.CreateCredentialInput](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.SSH == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 SSH 凭据存储。"}
		}
		item, err := s.stores.SSH.CreateCredential(p)
		return item, true, mapBotErr(err)

	case "ssh.credentials.delete":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.SSH == nil {
			return map[string]bool{"deleted": false}, true, nil
		}
		return map[string]bool{"deleted": true}, true, mapBotErr(s.stores.SSH.DeleteCredential(p.ID))

	case "ssh.servers.importConfig":
		p, err := params[struct {
			Path string `json:"path"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.SSH == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持导入 SSH 配置。"}
		}
		res, err := s.stores.SSH.ImportFromConfig(p.Path)
		return res, true, mapBotErr(err)

	case "ssh.servers.test":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.SSH == nil {
			return nil, true, &task.Error{Code: "unsupported", Message: "当前模式不支持 SSH 连接测试。"}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		check, err := s.stores.SSH.TestServer(ctx, p.ID)
		return check, true, mapBotErr(err)

	case "ssh.audit.list":
		p, err := params[struct {
			ServerID string `json:"serverId"`
			Limit    int    `json:"limit"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.SSH == nil {
			return []ssh.AuditEntry{}, true, nil
		}
		items, err := s.stores.SSH.ListAudit(p.ServerID, p.Limit)
		return items, true, mapBotErr(err)

	case "ssh.leases.list":
		p, err := params[struct {
			ActiveOnly bool `json:"activeOnly"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.SSH == nil {
			return []ssh.Lease{}, true, nil
		}
		items, err := s.stores.SSH.ListLeases(p.ActiveOnly)
		return items, true, mapBotErr(err)

	case "ssh.leases.revoke":
		p, err := params[struct {
			ID string `json:"id"`
		}](req)
		if err != nil {
			return nil, true, err
		}
		if s.stores == nil || s.stores.SSH == nil {
			return map[string]bool{"revoked": false}, true, nil
		}
		return map[string]bool{"revoked": true}, true, mapBotErr(s.stores.SSH.RevokeLease(p.ID))

	default:
		return nil, false, nil
	}
}
