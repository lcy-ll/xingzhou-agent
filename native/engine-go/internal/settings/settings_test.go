package settings

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"testing"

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
			ContextWindow: 1_000_000, MaxOutputTokens: 64_000,
		}},
	}, APIKey: "test-secret-a"}
	view, err := store.SaveProvider(input)
	if err != nil || len(store.secrets.keys) != 1 || !view.Providers[0].HasAPIKey {
		t.Fatalf("保存失败 %v", err)
	}
	info, err := os.Stat(filepath.Join(dir, credentialsFilename))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatalf("本地密钥文件权限无效: %v %v", info, err)
	}
	data, err := db.Read("config", "settings")
	if err != nil || bytes.Contains(data, []byte(input.APIKey)) {
		t.Fatalf("密钥不应存入 SQLite: %v", err)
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
	if _, err := store.SaveProvider(input); err != nil || len(store.secrets.keys) != 1 {
		t.Fatalf("轮换密钥失败: %v", err)
	}
	reopened, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	_, m, err := reopened.ModelClient("sample:global:vision")
	if err != nil || !m.SupportsImage || !m.SupportsReasoning || m.ContextWindow != 1_000_000 || m.MaxOutputTokens != 64_000 ||
		m.ReasoningEffort != "high" || len(m.ReasoningLevels) != 3 {
		t.Fatalf("恢复模型失败: %+v %v", m, err)
	}
	input.APIKey, input.ClearKey = "", true
	view, err = reopened.SaveProvider(input)
	if err != nil || view.Providers[0].HasAPIKey || len(reopened.secrets.keys) != 0 {
		t.Fatalf("清除密钥失败: %v", err)
	}
}

func TestLegacyReferenceKeepsProviderAndModels(t *testing.T) {
	dir := t.TempDir()
	db, err := storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	provider := Provider{ID: "legacy", Name: "旧提供商", Base: "https://example.com/v1", Models: []Model{{ID: "sample"}}}
	store, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.save(saved{Providers: []savedProvider{{Provider: provider, SecretRef: "old-keychain-reference"}}}); err != nil {
		t.Fatal(err)
	}
	reopened, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	view := reopened.Get().Providers[0]
	if view.HasAPIKey || !view.NeedsAPIKey || len(view.Models) != 1 || view.Models[0].ID != "sample" {
		t.Fatal("旧提供商应保留模型并提示补填密钥")
	}
	if _, err := os.Stat(filepath.Join(dir, credentialsFilename)); !os.IsNotExist(err) {
		t.Fatalf("读取旧配置时不应创建密钥文件: %v", err)
	}
	if _, _, err := reopened.ModelClient("legacy:sample"); err == nil || task.ProtocolError(err).Code != "key_required" {
		t.Fatalf("旧密钥应提示补填: %v", err)
	}
	updated, err := reopened.SaveProvider(ProviderInput{Provider: provider, APIKey: "test-secret-replacement"})
	if err != nil || !updated.Providers[0].HasAPIKey || updated.Providers[0].NeedsAPIKey {
		t.Fatalf("补填本地密钥失败: %v", err)
	}
	if _, _, err := reopened.ModelClient("legacy:sample"); err != nil {
		t.Fatalf("旧模型无法使用新保存的本地密钥: %v", err)
	}
}
