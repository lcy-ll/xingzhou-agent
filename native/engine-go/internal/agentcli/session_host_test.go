package agentcli

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/task"
)

// TestFakeAgentCLIProcess 是测试用假本地 CLI 入口：由临时脚本复用当前测试二进制启动，按 JSON 行协议应答。
func TestFakeAgentCLIProcess(t *testing.T) {
	if os.Getenv("AGENTCLI_FAKE") != "1" {
		return
	}
	switch os.Getenv("AGENTCLI_FAKE_KIND") {
	case "codex":
		fakeCodexProcess()
	case "acp":
		fakeACPProcess()
	case "pi":
		fakePiProcess()
	}
}

func fakeLog(event, prompt string) {
	path := os.Getenv("AGENTCLI_FAKE_LOG")
	if path == "" {
		return
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return
	}
	defer f.Close()
	raw, _ := json.Marshal(map[string]string{"event": event, "prompt": prompt})
	_, _ = f.Write(append(raw, '\n'))
}

func fakeCodexProcess() {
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
			fakeLog("initialize", "")
			_ = enc.Encode(map[string]any{"id": id, "result": map[string]any{}})
		case "initialized":
		case "thread/start":
			fakeLog("thread/start", "")
			_ = enc.Encode(map[string]any{"id": id, "result": map[string]any{"thread": map[string]any{"id": "thr_fake_1"}}})
		case "thread/resume":
			fakeLog("thread/resume", "")
			if os.Getenv("AGENTCLI_FAKE_NO_RESUME") == "1" {
				_ = enc.Encode(map[string]any{"id": id, "error": map[string]any{"code": -32601, "message": "resume unsupported"}})
				continue
			}
			threadID := "thr_fake_1"
			if params, ok := req["params"].(map[string]any); ok {
				if value, ok := params["threadId"].(string); ok && value != "" {
					threadID = value
				}
			}
			_ = enc.Encode(map[string]any{"id": id, "result": map[string]any{"thread": map[string]any{"id": threadID}}})
		case "turn/start":
			prompt := fakeCodexPrompt(req["params"])
			fakeLog("turn/start", prompt)
			_ = enc.Encode(map[string]any{"id": id, "result": map[string]any{}})
			_ = enc.Encode(map[string]any{"method": "item/agentMessage/delta", "params": map[string]any{"delta": "codex:" + prompt}})
			_ = enc.Encode(map[string]any{"method": "turn/completed", "params": map[string]any{"turn": map[string]any{"status": "completed"}}})
		default:
			if hasID && method != "" {
				_ = enc.Encode(map[string]any{"id": id, "error": map[string]any{"code": -32601, "message": "unsupported"}})
			}
		}
	}
}

func fakeCodexPrompt(raw any) string {
	params, _ := raw.(map[string]any)
	items, _ := params["input"].([]any)
	var parts []string
	for _, item := range items {
		if m, ok := item.(map[string]any); ok {
			if text, ok := m["text"].(string); ok {
				parts = append(parts, text)
			}
		}
	}
	return strings.Join(parts, "\n")
}

func fakeACPProcess() {
	scanner := bufio.NewScanner(os.Stdin)
	enc := json.NewEncoder(os.Stdout)
	acpConfig := []any{map[string]any{
		"id": "model", "category": "model", "type": "select",
		"options": []any{map[string]any{"value": "model-a", "name": "Model A"}, map[string]any{"value": "model-b", "name": "Model B"}},
	}}
	sessionResult := func(sessionID string) map[string]any {
		return map[string]any{"sessionId": sessionID, "configOptions": acpConfig}
	}
	for scanner.Scan() {
		var req map[string]any
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			continue
		}
		method, _ := req["method"].(string)
		id, hasID := req["id"]
		params, _ := req["params"].(map[string]any)
		switch method {
		case "initialize":
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "result": map[string]any{}})
		case "session/new":
			fakeLog("session/new", "")
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "result": sessionResult("acp_sess_1")})
		case "session/load":
			fakeLog("session/load", "")
			if os.Getenv("AGENTCLI_FAKE_NO_RESUME") == "1" {
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": -32601, "message": "load unsupported"}})
				continue
			}
			sessionID := "acp_sess_1"
			if value, ok := params["sessionId"].(string); ok && value != "" {
				sessionID = value
			}
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "result": sessionResult(sessionID)})
		case "session/set_config_option", "session/set_model":
			fakeLog("session/set_config_option", "")
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "result": map[string]any{}})
		case "session/prompt":
			prompt := fakeACPPrompt(params)
			fakeLog("session/prompt", prompt)
			sessionID, _ := params["sessionId"].(string)
			_ = enc.Encode(map[string]any{
				"jsonrpc": "2.0", "method": "session/update",
				"params": map[string]any{"sessionId": sessionID, "update": map[string]any{
					"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "acp:" + prompt},
				}},
			})
			_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "result": map[string]any{"stopReason": "end_turn"}})
		default:
			if hasID && method != "" {
				_ = enc.Encode(map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": -32601, "message": "unsupported"}})
			}
		}
	}
}

func fakeACPPrompt(params map[string]any) string {
	items, _ := params["prompt"].([]any)
	var parts []string
	for _, item := range items {
		if m, ok := item.(map[string]any); ok {
			if text, ok := m["text"].(string); ok {
				parts = append(parts, text)
			}
		}
	}
	return strings.Join(parts, "\n")
}

func fakePiProcess() {
	scanner := bufio.NewScanner(os.Stdin)
	enc := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var req map[string]any
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			continue
		}
		eventType, _ := req["type"].(string)
		id, _ := req["id"].(string)
		respond := func(data any) {
			body := map[string]any{"type": "response", "id": id, "success": true}
			if data != nil {
				body["data"] = data
			}
			_ = enc.Encode(body)
		}
		switch eventType {
		case "get_available_models":
			respond(map[string]any{"models": []any{map[string]any{"id": "m1", "provider": "p", "name": "M1"}}})
		case "set_model":
			fakeLog("set_model", "")
			respond(nil)
		case "prompt":
			prompt, _ := req["message"].(string)
			fakeLog("prompt", prompt)
			_ = enc.Encode(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_delta", "delta": "pi:" + prompt}})
			respond(nil)
			_ = enc.Encode(map[string]any{"type": "agent_settled"})
		default:
			if id != "" {
				_ = enc.Encode(map[string]any{"type": "response", "id": id, "success": false, "error": "unsupported"})
			}
		}
	}
}

type fakeLogEntry struct {
	Event  string `json:"event"`
	Prompt string `json:"prompt"`
}

func setupFakeAgent(t *testing.T, kind string) (dir, logPath, script string) {
	t.Helper()
	dir = t.TempDir()
	bin, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	script = filepath.Join(dir, "fake-"+kind)
	body := fmt.Sprintf("#!/bin/sh\nexec %q -test.run=^TestFakeAgentCLIProcess$ -- \"$@\"\n", bin)
	if err := os.WriteFile(script, []byte(body), 0755); err != nil {
		t.Fatal(err)
	}
	logPath = filepath.Join(dir, "events.jsonl")
	t.Setenv("AGENTCLI_FAKE", "1")
	t.Setenv("AGENTCLI_FAKE_KIND", kind)
	t.Setenv("AGENTCLI_FAKE_LOG", logPath)
	return dir, logPath, script
}

func readFakeLog(t *testing.T, path string) []fakeLogEntry {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		t.Fatal(err)
	}
	var out []fakeLogEntry
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var entry fakeLogEntry
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("非法假 CLI 日志 %q: %v", line, err)
		}
		out = append(out, entry)
	}
	return out
}

func countFakeEvents(entries []fakeLogEntry, event string) int {
	count := 0
	for _, entry := range entries {
		if entry.Event == event {
			count++
		}
	}
	return count
}

func fakePrompts(entries []fakeLogEntry, event string) []string {
	var out []string
	for _, entry := range entries {
		if entry.Event == event {
			out = append(out, entry.Prompt)
		}
	}
	return out
}

func fakeCodexConfig(script string) Config {
	return Config{
		ID: "codex1", Kind: "codex", Name: "Fake Codex", Executable: script,
		Models: []Model{{ID: "gpt-5", Name: "GPT-5", Effort: []string{"low", "high"}}},
	}
}

func TestHostCodexKeepsThreadAcrossTurnsAndResumesAfterClose(t *testing.T) {
	dir, logPath, script := setupFakeAgent(t, "codex")
	cfg := fakeCodexConfig(script)
	project := &task.Project{ID: "p", Path: dir}
	selected := cfg.Models[0]
	var texts []string
	emit := func(u task.Update) {
		if u.Text != "" {
			texts = append(texts, u.Text)
		}
	}
	persisted := ""
	sessionInput := func(text string) task.RunInput {
		return task.RunInput{
			AgentID: "cli:codex1", SessionID: "sess_codex", ExternalSessionID: persisted,
			Project: project, RequireApproval: true,
			Turns: []task.Turn{{Role: "user", Text: text}},
			Approve: func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil },
			OnExternalSession: func(agentID, extID string) error {
				if agentID != "cli:codex1" {
					t.Fatalf("OnExternalSession agentID = %q", agentID)
				}
				persisted = extID
				return nil
			},
		}
	}

	host := NewHost()
	if err := host.Run(context.Background(), cfg, selected, sessionInput("第一轮"), emit); err != nil {
		t.Fatalf("首轮执行失败: %v", err)
	}
	if persisted != "thr_fake_1" {
		t.Fatalf("应持久化 Codex 线程 ID，实际 %q", persisted)
	}
	if host.ActiveSessions() != 1 {
		t.Fatalf("首轮后应保持 1 个常驻会话，实际 %d", host.ActiveSessions())
	}
	if err := host.Run(context.Background(), cfg, selected, sessionInput("第二轮"), emit); err != nil {
		t.Fatalf("同一会话第二轮失败: %v", err)
	}
	if host.ActiveSessions() != 1 {
		t.Fatalf("同会话第二轮不应新建连接，实际常驻 %d", host.ActiveSessions())
	}
	host.Close()
	if host.ActiveSessions() != 0 {
		t.Fatalf("Close 后应回收全部常驻连接，实际 %d", host.ActiveSessions())
	}

	resumed := NewHost()
	defer resumed.Close()
	if err := resumed.Run(context.Background(), cfg, selected, sessionInput("第三轮"), emit); err != nil {
		t.Fatalf("恢复会话第三轮失败: %v", err)
	}
	entries := readFakeLog(t, logPath)
	if got := countFakeEvents(entries, "thread/start"); got != 1 {
		t.Fatalf("跨轮应只建一次线程，实际 thread/start=%d 日志=%+v", got, entries)
	}
	if got := countFakeEvents(entries, "thread/resume"); got != 1 {
		t.Fatalf("重启后应调用一次 thread/resume 恢复线程，实际 %d", got)
	}
	if got := countFakeEvents(entries, "turn/start"); got != 3 {
		t.Fatalf("应执行 3 轮，实际 %d", got)
	}
	prompts := fakePrompts(entries, "turn/start")
	if len(prompts) != 3 {
		t.Fatalf("turn/start 提示词数量异常: %+v", prompts)
	}
	if !strings.Contains(prompts[0], "第一轮") {
		t.Fatalf("首轮应带上当前指令，实际 %q", prompts[0])
	}
	if prompts[1] != "第二轮" || prompts[2] != "第三轮" {
		t.Fatalf("常驻/恢复后的轮次只应发送最新用户消息，实际 %q / %q", prompts[1], prompts[2])
	}
	if count := countFakeEvents(entries, "initialize"); count != 2 {
		t.Fatalf("建连两次应握手两次，实际 %d", count)
	}
	if !containsText(texts, "codex:第三轮") {
		t.Fatalf("应透传第三轮流式文本，实际 %v", texts)
	}
}

func TestHostCodexFallsBackToNewThreadWhenResumeUnsupported(t *testing.T) {
	dir, logPath, script := setupFakeAgent(t, "codex")
	t.Setenv("AGENTCLI_FAKE_NO_RESUME", "1")
	cfg := fakeCodexConfig(script)
	host := NewHost()
	defer host.Close()
	var texts []string
	err := host.Run(context.Background(), cfg, cfg.Models[0], task.RunInput{
		AgentID: "cli:codex1", SessionID: "sess_codex", ExternalSessionID: "thr_old",
		Project: &task.Project{Path: dir}, Turns: []task.Turn{{Role: "user", Text: "继续"}},
		Approve: func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil },
	}, func(u task.Update) { texts = append(texts, u.Text) })
	if err != nil {
		t.Fatalf("恢复失败时应回退新建线程，实际错误: %v", err)
	}
	entries := readFakeLog(t, logPath)
	if countFakeEvents(entries, "thread/resume") != 1 || countFakeEvents(entries, "thread/start") != 1 {
		t.Fatalf("应先尝试恢复并回退新建线程，日志=%+v", entries)
	}
	if !containsText(texts, "codex:") {
		t.Fatalf("应正常返回文本，实际 %v", texts)
	}
}

func TestHostACPReusesSessionAndLoadsForResume(t *testing.T) {
	dir, logPath, script := setupFakeAgent(t, "acp")
	cfg := Config{
		ID: "acp1", Kind: "acp", Name: "Fake ACP", Executable: script,
		Models: []Model{{ID: "model-a", Name: "Model A"}, {ID: "model-b", Name: "Model B"}},
	}
	project := &task.Project{Path: dir}
	persisted := ""
	var texts []string
	emit := func(u task.Update) {
		if u.Text != "" {
			texts = append(texts, u.Text)
		}
	}
	sessionInput := func(text string) task.RunInput {
		return task.RunInput{
			AgentID: "cli:acp1", SessionID: "sess_acp", ExternalSessionID: persisted,
			Project: project, Turns: []task.Turn{{Role: "user", Text: text}},
			OnExternalSession: func(agentID, extID string) error {
				persisted = extID
				return nil
			},
		}
	}
	host := NewHost()
	if err := host.Run(context.Background(), cfg, cfg.Models[1], sessionInput("第一轮"), emit); err != nil {
		t.Fatalf("ACP 首轮失败: %v", err)
	}
	if persisted != "acp_sess_1" {
		t.Fatalf("应持久化 ACP 会话 ID，实际 %q", persisted)
	}
	if err := host.Run(context.Background(), cfg, cfg.Models[1], sessionInput("第二轮"), emit); err != nil {
		t.Fatalf("ACP 同会话第二轮失败: %v", err)
	}
	host.Close()

	resumed := NewHost()
	defer resumed.Close()
	if err := resumed.Run(context.Background(), cfg, cfg.Models[1], sessionInput("第三轮"), emit); err != nil {
		t.Fatalf("ACP 恢复后第三轮失败: %v", err)
	}
	entries := readFakeLog(t, logPath)
	if got := countFakeEvents(entries, "session/new"); got != 1 {
		t.Fatalf("跨轮应只建一次 ACP 会话，实际 %d (日志 %+v)", got, entries)
	}
	if got := countFakeEvents(entries, "session/load"); got != 1 {
		t.Fatalf("重启后应调用 session/load 恢复，实际 %d", got)
	}
	if got := countFakeEvents(entries, "session/set_config_option"); got != 2 {
		t.Fatalf("每次建连应设置一次模型，实际 %d", got)
	}
	prompts := fakePrompts(entries, "session/prompt")
	if len(prompts) != 3 || prompts[1] != "第二轮" || prompts[2] != "第三轮" {
		t.Fatalf("ACP 后续轮次只应发送最新用户消息，实际 %+v", prompts)
	}
	if !containsText(texts, "acp:第三轮") {
		t.Fatalf("应透传 ACP 流式文本，实际 %v", texts)
	}
}

func TestHostPiReusesProcessWithoutExternalID(t *testing.T) {
	dir, logPath, script := setupFakeAgent(t, "pi")
	cfg := Config{
		ID: "pi1", Kind: "pi", Name: "Fake Pi", Executable: script,
		Models: []Model{{ID: "p/m1", Name: "M1"}},
	}
	project := &task.Project{Path: dir}
	var texts []string
	emit := func(u task.Update) {
		if u.Text != "" {
			texts = append(texts, u.Text)
		}
	}
	input := func(text string) task.RunInput {
		return task.RunInput{
			AgentID: "cli:pi1", SessionID: "sess_pi", Project: project,
			Turns: []task.Turn{{Role: "user", Text: text}},
		}
	}
	host := NewHost()
	if err := host.Run(context.Background(), cfg, cfg.Models[0], input("第一轮"), emit); err != nil {
		t.Fatalf("Pi 首轮失败: %v", err)
	}
	if err := host.Run(context.Background(), cfg, cfg.Models[0], input("第二轮"), emit); err != nil {
		t.Fatalf("Pi 第二轮失败: %v", err)
	}
	if host.ActiveSessions() != 1 {
		t.Fatalf("Pi 同会话应复用 1 个常驻进程，实际 %d", host.ActiveSessions())
	}
	entries := readFakeLog(t, logPath)
	if countFakeEvents(entries, "set_model") != 1 || countFakeEvents(entries, "prompt") != 2 {
		t.Fatalf("Pi 跨轮应复用进程且只设一次模型，日志=%+v", entries)
	}
	prompts := fakePrompts(entries, "prompt")
	if len(prompts) != 2 || prompts[1] != "第二轮" {
		t.Fatalf("Pi 第二轮只应发送最新用户消息，实际 %+v", prompts)
	}
	if !containsText(texts, "pi:第二轮") {
		t.Fatalf("应透传 Pi 文本，实际 %v", texts)
	}
	host.Close()
	newHost := NewHost()
	defer newHost.Close()
	if err := newHost.Run(context.Background(), cfg, cfg.Models[0], input("第三轮"), emit); err != nil {
		t.Fatalf("Pi 新实例第三轮失败: %v", err)
	}
	entries = readFakeLog(t, logPath)
	if countFakeEvents(entries, "set_model") != 2 {
		t.Fatalf("Pi 关闭后应新建进程重新设置模型，日志=%+v", entries)
	}
}

func containsText(items []string, want string) bool {
	for _, item := range items {
		if strings.Contains(item, want) {
			return true
		}
	}
	return false
}
