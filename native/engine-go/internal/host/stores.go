// 宿主聚合上下文：集中持有第一阶段各领域 SQLite 存储实例，供 IPC v2 方法直接调用。
package host

import (
	"xingzhou-agent/native/engine-go/internal/bots"
	"xingzhou-agent/native/engine-go/internal/projects"
	"xingzhou-agent/native/engine-go/internal/routines"
	"xingzhou-agent/native/engine-go/internal/ssh"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/workflows"
)

// Stores 聚合最终版工作台的持久化存储模块。
type Stores struct {
	Bots        *bots.Store
	BotChat     *bots.ChatService
	Projects    *projects.Store
	Workflows   *workflows.Store
	WorkflowSvc *workflows.Service
	Routines    *routines.Store
	SSH         *ssh.Store
}

// NewStores 基于已打开的 SQLite 实例初始化全部领域存储。
func NewStores(db *storage.DB) *Stores {
	if db == nil {
		return nil
	}
	return &Stores{
		Bots:      bots.NewStore(db),
		Projects:  projects.NewStore(db),
		Workflows: workflows.NewStore(db),
		Routines:  routines.NewStore(db),
		SSH:       ssh.NewStore(db),
	}
}
