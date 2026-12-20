package live

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/agentcli"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

// TestFakeLiveCodexProcess 是 live 包集成测试用的假 Codex app-server 进程入口。
func TestFakeLiveCodexProcess(t *testing.T) {
	if os.Getenv("LIVE_FAKE_CODEX") != "1" {
		return
	}
	logPath := os.Getenv("LIVE_FAKE_LOG")
	logEvent := func(event, prompt string) {
		if logPath == "" {
			return
		}
		f, err := os.OpenFile(logPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if err != nil {
			return
		}
		defer f.Close()
		raw, _ := json.Marshal(map[string]string{"event": event, "prompt": prompt})
		_, _ = f.Write(append(raw, '\n'))
	}
	scanner := bufio.NewScanner(os.Stdin)
	enc := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var req map[string]any
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			continue
		}
		method, _ := req["method"].(string)
		id, hasID := req["id"]
		switch method {
		case "initialize":
			logEvent("initialize", "")
			_ = enc.Encode(map[string]any{"id": id, "result": map[string]any{}})
		case "initialized":
		case "thread/start":
			logEvent("thread/start", "")
			_ = enc.Encode(map[string]any{"id": id, "result": map[string]any{"thread": map[string]any{"id": "thr_live_1"}}})
		case "thread/resume":
			logEvent("thread/resume", "")
			threadID := "thr_live_1"
			if params, ok := req["params"].(map[string]any); ok {
				if value, ok := params["threadId"].(string); ok && value != "" {
					threadID = value
				}
			}
			_ = enc.Encode(map[string]any{"id": id, "result": map[string]any{"thread": map[string]any{"id": threadID}}})
		case "turn/start":
			prompt := ""
			if params, ok := req["params"].(map[string]any); ok {
				if items, ok := params["input"].([]any); ok {
					for _, item := range items {
						if m, ok := item.(map[string]any); ok {
							if text, ok := m["text"].(string); ok {
								prompt += text
							}
						}
					}
				}
			}
			logEvent("turn/start", prompt)
			_ = enc.Encode(map[string]any{"id": id, "result": map[string]any{}})
			_ = enc.Encode(map[string]any{"method": "item/agentMessage/delta", "params": map[string]any{"delta": "live:" + prompt}})
			_ = enc.Encode(map[string]any{"method": "turn/completed", "params": map[string]any{"turn": map[string]any{"status": "completed"}}})
		default:
			if hasID && method != "" {
				_ = enc.Encode(map[string]any{"id": id, "error": map[string]any{"code": -32601, "message": "unsupported"}})
			}
		}
	}
}

func TestRunnerPersistsAndResumesExternalAgentSession(t *testing.T) {
	dir := t.TempDir()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(dir, "fake-codex")
	body := fmt.Sprintf("#!/bin/sh\nexec %q -test.run=^TestFakeLiveCodexProcess$ -- \"$@\"\n", bin)
	if err := os.WriteFile(script, []byte(body), 0755); err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(dir, "codex.jsonl")
	t.Setenv("LIVE_FAKE_CODEX", "1")
	t.Setenv("LIVE_FAKE_LOG", logPath)

	db, err := storage.Open(filepath.Join(dir, "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := db.WithSQL(func(conn *sql.DB) error {
		_, err := conn.Exec(`INSERT INTO sessions (id, kind, origin, agent_id, model, effort, mode, title, status, created_at, updated_at)
			VALUES ('sess_bot', 'bot_main', 'bot_main', '', 'cli:codex1:real-a', '', 'chat', 'Bot 主对话', 'idle', '2026-01-01', '2026-01-01')`)
		return err
	}); err != nil {
		t.Fatal(err)
	}

	runner, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runner.Settings().SaveCLI(agentcli.Config{
		ID: "codex1", Kind: "codex", Name: "Fake Codex", Executable: script,
		Models: []agentcli.Model{{ID: "real-a", Name: "Real A"}},
	}); err != nil {
		t.Fatal(err)
	}
	project := &task.Project{ID: "p", Path: dir}
	runTurn := func(r *Runner, sessionID, modelID, text string) string {
		t.Helper()
		var out strings.Builder
		err := r.Run(context.Background(), task.RunInput{
			AgentID: "cli:codex1", SessionID: sessionID, ModelID: modelID, Project: project,
			RequireApproval: true, Turns: []task.Turn{{Role: "user", Text: text}},
			Approve: func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil },
		}, func(u task.Update) {
			if u.Text != "" {
				out.WriteString(u.Text)
			}
		})
		if err != nil {
			t.Fatalf("Runner.Run(%s) 失败: %v", text, err)
		}
		return out.String()
	}

	if text := runTurn(runner, "sess_bot", "cli:codex1:real-a", "第一轮"); !strings.Contains(text, "第一轮") {
		t.Fatalf("首轮回复异常: %q", text)
	}
	var extID, extAgent string
	if err := db.WithSQL(func(conn *sql.DB) error {
		return conn.QueryRow(`SELECT external_session_id, external_agent_id FROM sessions WHERE id='sess_bot'`).Scan(&extID, &extAgent)
	}); err != nil {
		t.Fatal(err)
	}
	if extID != "thr_live_1" || extAgent != "cli:codex1" {
		t.Fatalf("外部会话标识未持久化: extID=%q extAgent=%q", extID, extAgent)
	}

	// 第二轮：同进程复用已有线程；即使调用方不传 ExternalSessionID 也会从会话表读回。
	if text := runTurn(runner, "sess_bot", "cli:codex1:real-a", "第二轮"); !strings.Contains(text, "live:第二轮") {
		t.Fatalf("第二轮回复异常: %q", text)
	}
	runner.Close()

	// 重启后：新建 Runner，按已保存的外部线程 ID 恢复 Codex 线程并只发送最新用户消息。
	reopened, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	if text := runTurn(reopened, "sess_bot", "", "第三轮"); !strings.Contains(text, "live:第三轮") {
		t.Fatalf("恢复后第三轮回复异常: %q", text)
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	var lastPrompt string
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if line == "" {
			continue
		}
		var entry struct {
			Event  string `json:"event"`
			Prompt string `json:"prompt"`
		}
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("非法假进程日志 %q: %v", line, err)
		}
		counts[entry.Event]++
		if entry.Event == "turn/start" {
			lastPrompt = entry.Prompt
		}
	}
	if counts["thread/start"] != 1 || counts["thread/resume"] != 1 || counts["turn/start"] != 3 {
		t.Fatalf("线程复用/恢复次数不符: %+v", counts)
	}
	if lastPrompt != "第三轮" {
		t.Fatalf("恢复后的轮次应只发送最新用户消息，实际 %q", lastPrompt)
	}
	if counts["initialize"] != 2 {
		t.Fatalf("应两次建连（首次与重启恢复），实际 %d", counts["initialize"])
	}
}
