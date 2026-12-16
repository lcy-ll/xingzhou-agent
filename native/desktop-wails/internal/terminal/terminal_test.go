package terminal

import (
	"encoding/base64"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

var ansiPattern = regexp.MustCompile(`\x1b\[[0-9;?]*[a-zA-Z]|\x1b\][^\x07]*\x07`)

// 行内建议的灰色（真彩色 #9aa4b5），需与 shell_integration.go 中 ZSH_AUTOSUGGEST_HIGHLIGHT_STYLE 保持一致。
const suggestColor = "\x1b[38;2;154;164;181m"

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
	if !strings.Contains(string(rc), "matcher-list") || !strings.Contains(string(rc), "ZSH_AUTOSUGGEST_STRATEGY=(xz history)") {
		t.Fatalf(".zshrc 应启用大小写不敏感补全与路径策略: %s", rc)
	}
	if !strings.Contains(string(rc), "ZSH_AUTOSUGGEST_HIGHLIGHT_STYLE='fg=#9aa4b5'") {
		t.Fatalf(".zshrc 应使用清晰可读的灰色建议颜色: %s", rc)
	}
	if _, err := os.Stat(filepath.Join(dir, "xz-autosuggest.zsh")); err != nil {
		t.Fatalf("缺少 xz-autosuggest.zsh: %v", err)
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

func TestXzAutosuggestStrategyDirect(t *testing.T) {
	if _, err := os.Stat("/bin/zsh"); err != nil {
		t.Skip("/bin/zsh 不存在")
	}
	scriptDir := t.TempDir()
	if err := writeZshIntegration(scriptDir); err != nil {
		t.Fatal(err)
	}
	project := t.TempDir()
	for _, dir := range []string{"Users", "Library", "Documents"} {
		if err := os.Mkdir(filepath.Join(project, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(project, "alpha.txt"), []byte("a"), 0600); err != nil {
		t.Fatal(err)
	}
	script := `source "` + filepath.Join(scriptDir, "xz-autosuggest.zsh") + `"
cd "` + project + `"
for line in "cd us" "cd lib" "ls al" "cat al" "cd .." "cd " "cd users/" "cd ../" "cd us/" "echo al" "cd /tmp/xz-no-such"; do
  suggestion=""
  _zsh_autosuggest_strategy_xz "$line"
  print -r -- "$line=>$suggestion"
done`
	cmd := exec.Command("/bin/zsh", "-f", "-c", script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("运行 zsh 策略脚本失败: %v\n%s", err, out)
	}
	got := strings.TrimSpace(string(out))
	for _, want := range []string{
		"cd us=>cd Users/",
		"cd lib=>cd Library/",
		"ls al=>ls alpha.txt",
		"cat al=>cat alpha.txt",
		"cd ..=>cd ../",
		"cd =>",
		"cd users/=>cd Users/",
		"cd ../=>",
		"cd us/=>",
		"echo al=>",
		"cd /tmp/xz-no-such=>",
	} {
		if !strings.Contains(got, want+"\n") && got != want && !strings.HasSuffix(got, "\n"+want) {
			t.Fatalf("策略输出缺少 %q:\n%s", want, got)
		}
	}
}

func waitRawContains(t *testing.T, mu *sync.Mutex, raw *strings.Builder, needle string, timeout time.Duration) string {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		mu.Lock()
		text := raw.String()
		mu.Unlock()
		if strings.Contains(text, needle) {
			return text
		}
		time.Sleep(60 * time.Millisecond)
	}
	mu.Lock()
	defer mu.Unlock()
	t.Fatalf("等待输出包含 %q 超时，当前输出: %q", needle, raw.String())
	return ""
}

func newZshTestManager(t *testing.T) (*Manager, *sync.Mutex, *strings.Builder, chan struct{}) {
	t.Helper()
	var mu sync.Mutex
	var raw strings.Builder
	exited := make(chan struct{}, 1)
	manager := NewManager(t.TempDir(), func(event string, payload any) {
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
	return manager, &mu, &raw, exited
}

func TestManagerZshInlinePathSuggestionCorrectsCase(t *testing.T) {
	if _, err := os.Stat("/bin/zsh"); err != nil {
		t.Skip("/bin/zsh 不存在")
	}
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, ".zshrc"), []byte("setopt EXTENDED_HISTORY\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	cwd := t.TempDir()
	if err := os.Mkdir(filepath.Join(cwd, "Users"), 0700); err != nil {
		t.Fatal(err)
	}
	manager, mu, raw, exited := newZshTestManager(t)
	defer manager.CloseAll()
	info, err := manager.Create(CreateOptions{Shell: "/bin/zsh", Cwd: cwd, Cols: 120, Rows: 30})
	if err != nil {
		t.Fatal(err)
	}
	waitRawContains(t, mu, raw, "133;A", 8*time.Second)
	if err := manager.Write(info.ID, "cd us"); err != nil {
		t.Fatal(err)
	}
	waitRawContains(t, mu, raw, suggestColor+"ers/", 6*time.Second)
	mu.Lock()
	beforeAccept := stripANSI(raw.String())
	mu.Unlock()
	if !strings.Contains(beforeAccept, "Users/") {
		t.Fatalf("输入小写路径时应显示真实大小写 Users/ 的建议: %q", beforeAccept)
	}
	// 右方向键接受补全并回车，应进入真实的 Users 目录
	if err := manager.Write(info.ID, "\x1b[C\r"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if err := manager.Write(info.ID, "pwd\r"); err != nil {
		t.Fatal(err)
	}
	waitRawContains(t, mu, raw, filepath.Join(cwd, "Users"), 6*time.Second)
	if err := manager.Write(info.ID, "exit\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-exited:
	case <-time.After(6 * time.Second):
		t.Fatal("等待 zsh 退出超时")
	}
}

func TestManagerZshTabCompletionCaseInsensitive(t *testing.T) {
	if _, err := os.Stat("/bin/zsh"); err != nil {
		t.Skip("/bin/zsh 不存在")
	}
	t.Setenv("HOME", t.TempDir())
	cwd := t.TempDir()
	if err := os.Mkdir(filepath.Join(cwd, "Users"), 0700); err != nil {
		t.Fatal(err)
	}
	manager, mu, raw, exited := newZshTestManager(t)
	defer manager.CloseAll()
	info, err := manager.Create(CreateOptions{Shell: "/bin/zsh", Cwd: cwd, Cols: 120, Rows: 30})
	if err != nil {
		t.Fatal(err)
	}
	waitRawContains(t, mu, raw, "133;A", 8*time.Second)
	if err := manager.Write(info.ID, "cd us\t"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond)
	if err := manager.Write(info.ID, "\r"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if err := manager.Write(info.ID, "pwd\r"); err != nil {
		t.Fatal(err)
	}
	waitRawContains(t, mu, raw, filepath.Join(cwd, "Users"), 6*time.Second)
	if err := manager.Write(info.ID, "exit\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-exited:
	case <-time.After(6 * time.Second):
		t.Fatal("等待 zsh 退出超时")
	}
}

func TestManagerZshBareCdDoesNotSuggestStaleHistory(t *testing.T) {
	if _, err := os.Stat("/bin/zsh"); err != nil {
		t.Skip("/bin/zsh 不存在")
	}
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, ".zsh_history"), []byte(": 1700000000:0;cd ../\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".zshrc"), []byte("HISTFILE=$HOME/.zsh_history\nHISTSIZE=1000\nSAVEHIST=1000\nsetopt EXTENDED_HISTORY\n"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	manager, mu, raw, _ := newZshTestManager(t)
	defer manager.CloseAll()
	info, err := manager.Create(CreateOptions{Shell: "/bin/zsh", Cwd: t.TempDir(), Cols: 120, Rows: 30})
	if err != nil {
		t.Fatal(err)
	}
	waitRawContains(t, mu, raw, "133;A", 8*time.Second)
	if err := manager.Write(info.ID, "cd "); err != nil {
		t.Fatal(err)
	}
	time.Sleep(500 * time.Millisecond)
	mu.Lock()
	text := raw.String()
	mu.Unlock()
	if strings.Contains(text, "../") {
		t.Fatalf("只输入 cd 加空格时不应再显示历史里的 ../ 建议: %q", text)
	}
	_ = manager.Write(info.ID, "\x03exit\n")
}

func TestManagerZshEnterWorksAfterCaseCorrection(t *testing.T) {
	if _, err := os.Stat("/bin/zsh"); err != nil {
		t.Skip("/bin/zsh 不存在")
	}
	t.Setenv("HOME", t.TempDir())
	cwd := t.TempDir()
	if err := os.Mkdir(filepath.Join(cwd, "Users"), 0700); err != nil {
		t.Fatal(err)
	}
	manager, mu, raw, exited := newZshTestManager(t)
	defer manager.CloseAll()
	info, err := manager.Create(CreateOptions{Shell: "/bin/zsh", Cwd: cwd, Cols: 120, Rows: 30})
	if err != nil {
		t.Fatal(err)
	}
	waitRawContains(t, mu, raw, "133;A", 8*time.Second)
	if err := manager.Write(info.ID, "cd users"); err != nil {
		t.Fatal(err)
	}
	waitRawContains(t, mu, raw, suggestColor+"/", 6*time.Second)
	// 直接回车应执行已纠正的真实路径 cd Users
	if err := manager.Write(info.ID, "\r"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond)
	if err := manager.Write(info.ID, "pwd\r"); err != nil {
		t.Fatal(err)
	}
	waitRawContains(t, mu, raw, filepath.Join(cwd, "Users"), 6*time.Second)
	if err := manager.Write(info.ID, "exit\n"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-exited:
	case <-time.After(6 * time.Second):
		t.Fatal("等待 zsh 退出超时")
	}
}
