package settings

import (
	"bytes"
	"context"
	"path/filepath"
	"testing"

	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

type memorySecrets map[string]string

func (s memorySecrets) Available() bool { return true }
func (s memorySecrets) Put(key, value string) error {
	s[key] = value
	return nil
}
func (s memorySecrets) Get(key string) (string, error) { return s[key], nil }
func (s memorySecrets) Delete(key string) error {
	delete(s, key)
	return nil
}

func TestProviderSecretRotationAndAddressBinding(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "data")
	db, err := storage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	secrets := memorySecrets{}
	store, err := New(db, secrets)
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
	if err != nil || len(secrets) != 1 || !view.Providers[0].HasAPIKey {
		t.Fatalf("保存失败 %v", err)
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
	if _, err := store.SaveProvider(input); err != nil || len(secrets) != 1 {
		t.Fatalf("轮换密钥失败: %v", err)
	}
	reopened, err := New(db, secrets)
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
	if err != nil || view.Providers[0].HasAPIKey || len(secrets) != 0 {
		t.Fatalf("清除密钥失败: %v", err)
	}
}
