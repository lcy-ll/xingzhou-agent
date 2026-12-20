package settings

import (
	"os"
	"path/filepath"
	"testing"

	"xingzhou-agent/native/engine-go/internal/agentcli"
	"xingzhou-agent/native/engine-go/internal/agents"
	"xingzhou-agent/native/engine-go/internal/storage"
)

func TestAgentsCatalogSeparatesNativeGeminiAndCLIs(t *testing.T) {
	dir := t.TempDir()
	db, err := storage.Open(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.SaveProvider(ProviderInput{
		Provider: Provider{ID: "prov", Name: "Prov", Base: "https://example.com/v1", Models: []Model{{ID: "m1", Name: "M1"}}},
		APIKey:   "test-key",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.SaveCLI(agentcli.Config{
		ID: "codex1", Kind: "codex", Name: "Fake Codex", Executable: "/bin/sh",
		Models: []agentcli.Model{{ID: "real-a", Name: "Real A", Effort: []string{"low", "high"}}},
	}); err != nil {
		t.Fatal(err)
	}
	geminiBin := filepath.Join(dir, "gemini-app-run")
	if err := os.WriteFile(geminiBin, []byte("#!/bin/sh\nexit 0\n"), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GEMINI_APP_RUN_BIN", geminiBin)

	list := store.Agents()
	byID := map[string]agents.Descriptor{}
	for _, item := range list {
		byID[item.ID] = item
	}
	native, ok := byID[agents.NativeID]
	if !ok {
		t.Fatalf("缺少 native Agent: %+v", list)
	}
	if len(native.Models) != 1 || native.Models[0].ID != "prov:m1" {
		t.Fatalf("native 只应包含自研模型循环模型，实际 %+v", native.Models)
	}
	if !native.Capabilities.Persistent || !native.Capabilities.PlanOnly || !native.Capabilities.Approvals {
		t.Fatalf("native 能力声明不完整: %+v", native.Capabilities)
	}

	gemini, ok := byID[agents.GeminiID]
	if !ok {
		t.Fatalf("Gemini.app 应作为独立 Agent 存在: %+v", list)
	}
	if gemini.Kind != agents.GeminiID || gemini.Name != "Gemini.app" || len(gemini.Models) != 1 ||
		gemini.Models[0].ID != "gemini-app" || !gemini.Models[0].GeminiDock {
		t.Fatalf("Gemini Agent 描述不符: %+v", gemini)
	}
	if gemini.Capabilities.Persistent || gemini.Capabilities.Resume || gemini.Capabilities.Approvals {
		t.Fatalf("Gemini.app 不应声明常驻/恢复/审批能力: %+v", gemini.Capabilities)
	}
	for _, model := range native.Models {
		if model.GeminiDock || model.CLIEngineID != "" {
			t.Fatalf("native 不应混入 Gemini 或 CLI 模型: %+v", model)
		}
	}

	cli, ok := byID["cli:codex1"]
	if !ok {
		t.Fatalf("本地 CLI 应各自成为独立 Agent: %+v", list)
	}
	if cli.Kind != "codex" || len(cli.Models) != 1 || cli.Models[0].ID != "cli:codex1:real-a" {
		t.Fatalf("CLI Agent 描述不符: %+v", cli)
	}
	if !cli.Capabilities.Persistent || !cli.Capabilities.Resume || !cli.Capabilities.PlanOnly ||
		!cli.Capabilities.Approvals || cli.Capabilities.Persistent != true {
		t.Fatalf("Codex Agent 能力声明不符: %+v", cli.Capabilities)
	}

	cfg, model, ok := store.CLIAgentModel("cli:codex1", "cli:codex1:real-a")
	if !ok || cfg.ID != "codex1" || model.ID != "real-a" {
		t.Fatalf("CLIAgentModel 解析失败: %+v %+v %v", cfg, model, ok)
	}
	if _, model, ok := store.CLIAgentModel("cli:codex1", ""); !ok || model.ID != "real-a" {
		t.Fatalf("空模型应回退首个模型: %+v %v", model, ok)
	}
	if _, _, ok := store.CLIAgentModel("cli:missing", ""); ok {
		t.Fatal("未知 CLI Agent 不应解析成功")
	}
}
