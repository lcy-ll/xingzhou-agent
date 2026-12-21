// 桌面外壳内置终端绑定：向前端暴露 PTY 会话管理与命令历史补全接口。
package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	goruntime "runtime"

	"github.com/wailsapp/wails/v2/pkg/runtime"

	"xingzhou-agent/native/desktop-wails/internal/terminal"
)

// terminalDataDir 确定内置终端用于保存历史记录与 shell 集成脚本的数据目录。
func (a *App) terminalDataDir() string {
	if a.dataDir != "" {
		return a.dataDir
	}
	if env := os.Getenv("XINGZHOU_DATA_DIR"); env != "" {
		return env
	}
	home, _ := os.UserHomeDir()
	if goruntime.GOOS == "darwin" {
		return filepath.Join(home, "Library", "Application Support", "行舟 Native")
	}
	return filepath.Join(home, ".xingzhou-native")
}

// terminalManager 懒加载终端管理器，并将 PTY 输出与退出事件转发给 Wails 前端。
func (a *App) terminalManager() *terminal.Manager {
	a.terminalMu.Lock()
	defer a.terminalMu.Unlock()
	if a.terminals == nil {
		a.terminals = terminal.NewManager(a.terminalDataDir(), func(event string, payload any) {
			ctx := a.currentContext()
			if ctx == nil {
				return
			}
			raw, err := json.Marshal(payload)
			if err != nil {
				return
			}
			runtime.EventsEmit(ctx, event, string(raw))
		})
	}
	return a.terminals
}

// TerminalCreate 创建一个新的本地 shell 终端会话（PTY）。
func (a *App) TerminalCreate(opts terminal.CreateOptions) (terminal.SessionInfo, error) {
	return a.terminalManager().Create(opts)
}

// TerminalList 返回当前存活的终端会话。
func (a *App) TerminalList() []terminal.SessionInfo {
	return a.terminalManager().List()
}

// TerminalWrite 向终端会话写入用户输入。
func (a *App) TerminalWrite(id, data string) error {
	return a.terminalManager().Write(id, data)
}

// TerminalResize 调整终端 PTY 的列数与行数。
func (a *App) TerminalResize(id string, cols, rows int) error {
	return a.terminalManager().Resize(id, cols, rows)
}

// TerminalSnapshot 返回终端会话的回放缓冲与字节偏移。
func (a *App) TerminalSnapshot(id string) (terminal.Snapshot, error) {
	return a.terminalManager().Snapshot(id)
}

// TerminalClose 关闭并回收终端会话。
func (a *App) TerminalClose(id string) error {
	return a.terminalManager().Close(id)
}

// TerminalHistory 返回命令历史补全建议（含路径补全与常用命令）。
func (a *App) TerminalHistory(query, cwd string, limit int) []terminal.HistoryEntry {
	return a.terminalManager().HistoryStore().Suggest(query, cwd, limit)
}

// TerminalRecordCommand 记录一条执行过的命令历史。
func (a *App) TerminalRecordCommand(entry terminal.HistoryEntry) error {
	return a.terminalManager().HistoryStore().Record(entry)
}
