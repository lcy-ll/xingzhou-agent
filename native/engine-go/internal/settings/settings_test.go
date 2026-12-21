package settings

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"xingzhou-agent/native/engine-go/internal/agentcli"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

func TestProviderSecretRotationAndAddressBinding(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	db, err := storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	input := ProviderInput{Provider: Provider{
		ID: "sample", Name: "测试", Base: "https://example.com/v1", Models: []Model{{
			ID: "global:vision", SupportsImage: true, SupportsReasoning: true,
			ReasoningEffort: "high", ReasoningLevels: []string{"low", "high", "xhigh", "high"},
			ContextWindow: 1_000_000, MaxOutputTokens: 64_000, UseResponsesAPI: true,
		}},
	}, APIKey: "test-secret-a"}
	view, err := store.SaveProvider(input)
	if err != nil || len(store.providers) != 1 || !view.Providers[0].HasAPIKey {
		t.Fatalf("保存失败 %v", err)
	}
	path := filepath.Join(dir, modelsFilename)
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("本地密钥文件权限无效: %v %v", info, err)
	}
	var saved modelsFile
	if err := readPrivateJSON(path, maxModelsFileBytes, &saved); err != nil ||
		len(saved.Providers) != 1 || saved.Providers[0].APIKey != input.APIKey ||
		saved.Providers[0].Models[0].ID != "global:vision" {
		t.Fatal("提供商、模型和密钥应写入同一个文件")
	}
	if _, err := db.Read("config", "settings"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("保存模型配置不应写入 SQLite: %v", err)
	}
	_, err = store.Probe(context.Background(), ProbeInput{ID: "sample", Base: "https://different.example/v1"})
	if task.ProtocolError(err).Code != "key_required" {
		t.Fatalf("不得把旧密钥用到新地址: %v", err)
	}
	input.APIKey, input.Base = "", "https://different.example/v1"
	if _, err := store.SaveProvider(input); task.ProtocolError(err).Code != "key_required" {
		t.Fatalf("更换地址应要求提供新的密钥: %v", err)
	}
	input.APIKey = "test-secret-b"
	if _, err := store.SaveProvider(input); err != nil || len(store.providers) != 1 {
		t.Fatalf("轮换密钥失败: %v", err)
	}
	reopened, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	_, m, err := reopened.ModelClient("sample:global:vision")
	if err != nil || !m.SupportsImage || !m.SupportsReasoning || !m.UseResponsesAPI || m.ContextWindow != 1_000_000 || m.MaxOutputTokens != 64_000 ||
		m.ReasoningEffort != "high" || len(m.ReasoningLevels) != 3 {
		t.Fatalf("恢复模型失败: %+v %v", m, err)
	}
	input.APIKey, input.ClearKey = "", true
	view, err = reopened.SaveProvider(input)
	if err != nil || view.Providers[0].HasAPIKey {
		t.Fatalf("清除密钥失败: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil || bytes.Contains(raw, []byte("test-secret-")) {
		t.Fatal("清除后文件不应保留旧密钥")
	}
}

func TestLegacyModelSettingsMigration(t *testing.T) {
	dir := t.TempDir()
	db, err := storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	provider := Provider{ID: "legacy", Name: "旧提供商", Base: "https://example.com/v1", Models: []Model{{ID: "sample"}}}
	old := Provider{ID: "keychain", Name: "早期提供商", Base: provider.Base, Models: provider.Models}
	type legacyProvider struct {
		Provider
		SecretRef string
	}
	legacy, err := json.Marshal(struct {
		Providers []legacyProvider
		Search    *Search
	}{
		Providers: []legacyProvider{{Provider: provider, SecretRef: "local-legacy-key"}, {Provider: old, SecretRef: "old-keychain-reference"}},
		Search:    &Search{Enabled: false, Provider: "bing"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := db.Save(storage.Entry{Kind: "config", Key: "settings", Value: legacy}); err != nil {
		t.Fatal(err)
	}
	legacyPath := filepath.Join(dir, legacyCredentialsFilename)
	if err := os.WriteFile(legacyPath, []byte(`{"local-legacy-key":"test-saved-key"}`), 0600); err != nil {
		t.Fatal(err)
	}
	store, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	view := store.Get()
	if view.Search.Enabled || len(view.Providers) != 2 || !view.Providers[0].HasAPIKey ||
		view.Providers[1].HasAPIKey || !view.Providers[1].NeedsAPIKey || view.Providers[1].Models[0].ID != "sample" {
		t.Fatal("迁移应保留搜索偏好、提供商、模型与原本的本地密钥")
	}
	if _, err := os.Stat(legacyPath); !os.IsNotExist(err) {
		t.Fatalf("迁移后应清理旧的明文文件: %v", err)
	}
	raw, err := db.Read("config", "settings")
	if err != nil || bytes.Contains(raw, []byte("SecretRef")) || bytes.Contains(raw, []byte("test-saved-key")) {
		t.Fatal("迁移后 SQLite 只应保留搜索偏好")
	}
	reopened, err := New(db)
	if err != nil || reopened.providers[0].APIKey != "test-saved-key" {
		t.Fatalf("重启后应从 models.json 恢复迁移的本地密钥: %v", err)
	}
	if _, _, err := reopened.ModelClient("keychain:sample"); err == nil || task.ProtocolError(err).Code != "key_required" {
		t.Fatalf("旧密钥应提示补填: %v", err)
	}
	updated, err := reopened.SaveProvider(ProviderInput{Provider: old, APIKey: "test-secret-replacement"})
	if err != nil || !updated.Providers[1].HasAPIKey || updated.Providers[1].NeedsAPIKey {
		t.Fatalf("补填本地密钥失败: %v", err)
	}
	if _, _, err := reopened.ModelClient("keychain:sample"); err != nil {
		t.Fatalf("旧模型无法使用新保存的本地密钥: %v", err)
	}
}

func TestWorkspaceRootPersistenceAndValidation(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	db, err := storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	if root := store.Get().WorkspaceRoot; root != "" {
		t.Fatalf("默认应使用内置工作区，实际: %q", root)
	}
	if _, err := store.SetWorkspaceRoot("relative/path"); err == nil || task.ProtocolError(err).Code != "invalid_params" {
		t.Fatalf("相对路径应被拒绝: %v", err)
	}
	file := filepath.Join(t.TempDir(), "not-a-dir")
	if err := os.WriteFile(file, []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.SetWorkspaceRoot(file); err == nil || task.ProtocolError(err).Code != "invalid_params" {
		t.Fatalf("文件路径应被拒绝: %v", err)
	}
	chosen := t.TempDir()
	canonical, err := filepath.EvalSymlinks(chosen)
	if err != nil {
		t.Fatal(err)
	}
	view, err := store.SetWorkspaceRoot(chosen)
	if err != nil || view.WorkspaceRoot != canonical {
		t.Fatalf("保存默认位置失败: view=%+v err=%v", view, err)
	}
	// 保存搜索设置不能覆盖默认保存位置。
	if _, err := store.SetSearch(Search{Enabled: false, Provider: "bing"}); err != nil {
		t.Fatal(err)
	}
	reopened, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.WorkspaceRoot() != canonical || reopened.Get().WorkspaceRoot != canonical {
		t.Fatalf("重启后未恢复默认保存位置: %q", reopened.WorkspaceRoot())
	}
	reset, err := reopened.SetWorkspaceRoot("")
	if err != nil || reset.WorkspaceRoot != "" {
		t.Fatalf("恢复默认失败: %+v %v", reset, err)
	}
	again, err := New(db)
	if err != nil || again.WorkspaceRoot() != "" {
		t.Fatalf("重置后重启仍应为内置工作区: %q %v", again.WorkspaceRoot(), err)
	}
}

func TestAgentComputerAccessDefaultsAndBlockedAppsAppend(t *testing.T) {
	zero := Agent{}
	if !zero.ComputerEnabled() {
		t.Fatal("未配置时电脑操控总开关默认开启只读巡检")
	}
	if zero.AllowDesktopAction() || zero.AllowBrowser() || zero.AllowBrowserEval() {
		t.Fatal("未显式开启时不得默认开放键鼠写操作、浏览器操控或脚本执行")
	}
	yes := true
	on := Agent{ComputerWriteEnabled: &yes, BrowserUseEnabled: &yes, BrowserEvalEnabled: &yes}
	if !on.AllowDesktopAction() || !on.AllowBrowser() || !on.AllowBrowserEval() {
		t.Fatal("显式开启三项分级开关后应全部允许")
	}
	off := false
	disabled := Agent{ComputerUseEnabled: &off, ComputerWriteEnabled: &yes, BrowserUseEnabled: &yes, BrowserEvalEnabled: &yes}
	if disabled.AllowDesktopAction() || disabled.AllowBrowser() || disabled.AllowBrowserEval() {
		t.Fatal("总开关关闭后分级能力必须全部不可用")
	}
	evalOnly := Agent{BrowserUseEnabled: &yes, BrowserEvalEnabled: &yes}
	if evalOnly.AllowBrowserEval() == false || evalOnly.AllowDesktopAction() {
		t.Fatal("仅开启浏览器时应只开放浏览器及脚本执行")
	}

	db, err := storage.Open(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	saved, err := store.SaveAgent(Agent{
		BlockedApps: []string{" 微信支付 ", "微信支付", "", "超过六十个字的规则会因为是无效的应用名称片段而被直接忽略掉不应该保存下来超过六十个字的规则会因为是无效的应用名称片段而被直接忽略掉"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(saved.BlockedApps) != 1 || saved.BlockedApps[0] != "微信支付" {
		t.Fatalf("保存 Agent 配置时应清洗、去重并过滤超长黑名单条目: %+v", saved.BlockedApps)
	}
}

func TestModelsMarkLocalProvidersAndCLIProviderName(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.SaveProvider(ProviderInput{Provider: Provider{
		ID: "local", Name: "lcy 本机", Base: "http://127.0.0.1:7864/v1",
		Models: []Model{{ID: "deepseek", SupportsImage: true}},
	}}); err != nil {
		t.Fatalf("保存本机提供商失败: %v", err)
	}
	if _, err := store.SaveProvider(ProviderInput{Provider: Provider{
		ID: "cloud", Name: "云端服务", Base: "https://example.com/v1",
		Models: []Model{{ID: "gpt-x"}},
	}, APIKey: "test-secret"}); err != nil {
		t.Fatalf("保存云端提供商失败: %v", err)
	}
	if _, err := store.SaveCLI(agentcli.Config{
		ID: "eng1", Kind: "codex", Name: "Codex CLI", Executable: "/bin/echo",
		Models: []agentcli.Model{{ID: "gpt-6-luna", Name: "GPT-6-Luna"}},
	}); err != nil {
		t.Fatalf("保存 CLI 引擎失败: %v", err)
	}
	byID := map[string]task.Model{}
	for _, m := range store.Models() {
		byID[m.ID] = m
	}
	local, ok := byID["local:deepseek"]
	if !ok || !local.Local || local.Provider != "lcy 本机" {
		t.Fatalf("本机提供商的模型应标记为本地并带提供商名称: %+v", local)
	}
	cloud, ok := byID["cloud:gpt-x"]
	if !ok || cloud.Local || cloud.Provider != "云端服务" {
		t.Fatalf("云端模型不应标记为本地: %+v", cloud)
	}
	cli, ok := byID["cli:eng1:gpt-6-luna"]
	if !ok || cli.Provider != "Codex CLI" || cli.Local {
		t.Fatalf("CLI 模型应带引擎名称且不标记为本地: %+v", cli)
	}
	for base, want := range map[string]bool{
		"http://localhost:11434/v1":   true,
		"http://127.0.0.1:7864/v1":    true,
		"http://[::1]:8080/v1":        true,
		"http://0.0.0.0:3425/v1":      true,
		"https://example.com/v1":      false,
		"http://192.168.1.20:8000/v1": false,
		"":                            false,
	} {
		if got := providerLocalBase(base); got != want {
			t.Fatalf("providerLocalBase(%q)=%v，期望 %v", base, got, want)
		}
	}
}
