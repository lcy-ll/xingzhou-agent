package terminal

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

var ansiPattern = regexp.MustCompile(`\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07`)

func stripANSI(text string) string {
	return ansiPattern.ReplaceAllString(text, "")
}

func TestHistoryRecordSuggestAndPathCompletion(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	historyPath := filepath.Join(dir, "terminal", "history.jsonl")
	store := NewHistory(historyPath)
	entries := []HistoryEntry{
		{Command: "git status", Cwd: "/work/a", At: time.Now().Add(-4 * time.Hour)},
		{Command: "git commit -m init", Cwd: "/work/a", At: time.Now().Add(-3 * time.Hour)},
		{Command: "npm test", Cwd: "/work/b", At: time.Now().Add(-2 * time.Hour)},
		{Command: "git status", Cwd: "/work/a", At: time.Now().Add(-time.Hour)},
	}
	for _, entry := range entries {
		if err := store.Record(entry); err != nil {
			t.Fatal(err)
		}
	}
	reloaded := NewHistory(historyPath)
	suggestions := reloaded.Suggest("git", "/work/a", 5)
	if len(suggestions) < 2 || suggestions[0].Command != "git status" {
		t.Fatalf("前缀匹配与最近使用应排在前面: %+v", suggestions)
	}
	if len(reloaded.Suggest("gst", "", 5)) == 0 || reloaded.Suggest("gst", "", 5)[0].Command != "git status" {
		t.Fatalf("模糊子序列匹配应命中 git status: %+v", reloaded.Suggest("gst", "", 5))
	}
	if got := reloaded.Suggest("dock", "/work/a", 5); len(got) == 0 || got[0].Command != "docker" {
		t.Fatalf("历史无匹配时应回退到常用命令: %+v", got)
	}

	project := t.TempDir()
	if err := os.WriteFile(filepath.Join(project, "alpha.txt"), []byte("a"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(project, "beta"), 0700); err != nil {
		t.Fatal(err)
	}
	pathSuggestions := reloaded.Suggest("cat al", project, 5)
	if len(pathSuggestions) == 0 || pathSuggestions[0].Command != "cat alpha.txt" {
		t.Fatalf("路径补全异常: %+v", pathSuggestions)
	}
	dirSuggestions := reloaded.Suggest("ls be", project, 5)
	if len(dirSuggestions) == 0 || dirSuggestions[0].Command != "ls beta/" {
		t.Fatalf("目录补全应带斜杠: %+v", dirSuggestions)
	}
}

func TestHistoryParsesZshHistory(t *testing.T) {
	dir := t.TempDir()
	zshFile := filepath.Join(dir, ".zsh_history")
	content := ": 1700000000:0;git status\n: 1700000100:0;echo one \\\ntwo\nplain-command\n"
	if err := os.WriteFile(zshFile, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
	h := &History{path: filepath.Join(dir, "history.jsonl"), zshPath: zshFile}
	got := h.Suggest("git", "", 5)
	if len(got) == 0 || got[0].Command != "git status" {
		t.Fatalf("应解析 zsh 扩展历史格式: %+v", got)
	}
	got = h.Suggest("plain", "", 5)
	if len(got) == 0 || got[0].Command != "plain-command" {
		t.Fatalf("应兼容普通行格式: %+v", got)
	}
}

func TestZshIntegrationFilesWritten(t *testing.T) {
	dir := t.TempDir()
	if err := writeZshIntegration(dir); err != nil {
		t.Fatal(err)
	}
	rc, err := os.ReadFile(filepath.Join(dir, ".zshrc"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rc), "133;D") || !strings.Contains(string(rc), "633;E") {
		t.Fatalf(".zshrc 应包含 OSC 标记输出: %s", rc)
	}
	if _, err := os.Stat(filepath.Join(dir, ".zshenv")); err != nil {
		t.Fatalf("缺少 .zshenv: %v", err)
	}
}

func TestManagerPTYSessionAndSnapshot(t *testing.T) {
	dir := t.TempDir()
	var mu sync.Mutex
	events := make(chan map[string]any, 64)
	manager := NewManager(dir, func(event string, payload any) {
		mu.Lock()
		defer mu.Unlock()
		raw, ok := payload.(dataEvent)
		if !ok {
			if exit, ok := payload.(exitEvent); ok {
				events <- map[string]any{"event": event, "id": exit.ID, "exitCode": exit.ExitCode}
			}
			return
		}
		events <- map[string]any{"event": event, "id": raw.ID, "data": raw.Data}
	})
	defer manager.CloseAll()

	info, err := manager.Create(CreateOptions{Shell: "/bin/sh", Cwd: t.TempDir(), Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	if !info.Alive || info.ID == "" {
		t.Fatalf("会话创建异常: %+v", info)
	}
	if err := manager.Resize(info.ID, 100, 30); err != nil {
		t.Fatal(err)
	}
	if err := manager.Write(info.ID, "echo xz-ok-$((2+3))\nexit\n"); err != nil {
		t.Fatal(err)
	}
	deadline := time.After(8 * time.Second)
	var output strings.Builder
	exited := false
	for !exited {
		select {
		case ev := <-events:
			if ev["event"] == terminalDataEvt && ev["id"] == info.ID {
				if raw, ok := ev["data"].(string); ok {
					decoded, _ := base64.StdEncoding.DecodeString(raw)
					output.Write(decoded)
				}
			}
			if ev["event"] == terminalExitEvt && ev["id"] == info.ID {
				exited = true
			}
		case <-deadline:
			t.Fatalf("等待终端退出超时，当前输出: %q", output.String())
		}
	}
	if !strings.Contains(output.String(), "xz-ok-5") {
		t.Fatalf("终端输出未包含命令结果: %q", output.String())
	}
	snapshot, err := manager.Snapshot(info.ID)
	if err != nil {
		t.Fatal(err)
	}
	decoded, _ := base64.StdEncoding.DecodeString(snapshot.Data)
	if snapshot.Seq <= 0 || !strings.Contains(string(decoded), "xz-ok-5") {
		t.Fatalf("快照缓冲异常: seq=%d data=%q", snapshot.Seq, string(decoded))
	}
}

func TestManagerZshIntegrationEmitsMarkers(t *testing.T) {
	if _, err := os.Stat("/bin/zsh"); err != nil {
		t.Skip("/bin/zsh 不存在")
	}
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, ".zshrc"), []byte("export XZ_TEST_RC=1\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)

	dir := t.TempDir()
	var mu sync.Mutex
	output := strings.Builder{}
	exited := make(chan struct{}, 1)
	manager := NewManager(dir, func(event string, payload any) {
		mu.Lock()
		defer mu.Unlock()
		if raw, ok := payload.(dataEvent); ok {
			decoded, _ := base64.StdEncoding.DecodeString(raw.Data)
			output.Write(decoded)
		}
		if _, ok := payload.(exitEvent); ok {
			select {
			case exited <- struct{}{}:
			default:
			}
		}
	})
	defer manager.CloseAll()

	info, err := manager.Create(CreateOptions{Shell: "/bin/zsh", Cwd: t.TempDir(), Cols: 100, Rows: 30})
	if err != nil {
		t.Fatal(err)
	}
	if !info.Integration {
		t.Fatal("zsh 应启用 shell 集成")
	}
	if err := manager.Write(info.ID, "echo xz-zsh-ok\nexit\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-exited:
	case <-time.After(10 * time.Second):
		mu.Lock()
		defer mu.Unlock()
		t.Fatalf("等待 zsh 退出超时，当前输出: %q", output.String())
	}
	mu.Lock()
	text := output.String()
	mu.Unlock()
	if !strings.Contains(text, "133;A") || !strings.Contains(text, "633;E") || !strings.Contains(text, "xz-zsh-ok") {
		t.Fatalf("zsh 集成标记或命令输出缺失: %q", text)
	}
	if !strings.Contains(text, "file://") {
		t.Fatalf("缺少 OSC 7 工作目录标记: %q", text)
	}
}

func TestManagerZshInlineSuggestionFromHistory(t *testing.T) {
	if _, err := os.Stat("/bin/zsh"); err != nil {
		t.Skip("/bin/zsh 不存在")
	}
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, ".zsh_history"), []byte(": 1700000000:0;echo xz-inline-ok\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".zshrc"), []byte("HISTFILE=$HOME/.zsh_history\nHISTSIZE=1000\nSAVEHIST=1000\nsetopt EXTENDED_HISTORY\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)

	dir := t.TempDir()
	var mu sync.Mutex
	var raw strings.Builder
	exited := make(chan struct{}, 1)
	manager := NewManager(dir, func(event string, payload any) {
		mu.Lock()
		defer mu.Unlock()
		if data, ok := payload.(dataEvent); ok {
			decoded, _ := base64.StdEncoding.DecodeString(data.Data)
			raw.Write(decoded)
		}
		if _, ok := payload.(exitEvent); ok {
			select {
			case exited <- struct{}{}:
			default:
			}
		}
	})
	defer manager.CloseAll()

	info, err := manager.Create(CreateOptions{Shell: "/bin/zsh", Cwd: t.TempDir(), Cols: 120, Rows: 30})
	if err != nil {
		t.Fatal(err)
	}
	if err := manager.Write(info.ID, "echo xz-inline"); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(6 * time.Second)
	suggestionShown := false
	for time.Now().Before(deadline) {
		mu.Lock()
		text := stripANSI(raw.String())
		mu.Unlock()
		if strings.Contains(text, "echo xz-inline-ok") {
			suggestionShown = true
			break
		}
		time.Sleep(80 * time.Millisecond)
	}
	if !suggestionShown {
		mu.Lock()
		defer mu.Unlock()
		t.Fatalf("输入前缀后应出现行内灰色补全: %q", stripANSI(raw.String()))
	}
	// 右方向键接受补全并回车执行
	if err := manager.Write(info.ID, "\x1b[C\r"); err != nil {
		t.Fatal(err)
	}
	if err := manager.Write(info.ID, "exit\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-exited:
	case <-time.After(6 * time.Second):
		t.Fatal("等待 zsh 退出超时")
	}
	mu.Lock()
	final := stripANSI(raw.String())
	mu.Unlock()
	if strings.Count(final, "xz-inline-ok") < 2 {
		t.Fatalf("接受补全后应执行完整命令并输出结果: %q", final)
	}
}
