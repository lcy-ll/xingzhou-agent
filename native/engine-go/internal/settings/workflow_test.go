package settings

import (
	"path/filepath"
	"testing"

	"xingzhou-agent/native/engine-go/internal/storage"
)

func TestWorkflowPrefsDefaultsAndSave(t *testing.T) {
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	store, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	prefs, err := store.Workflow()
	if err != nil {
		t.Fatal(err)
	}
	if !prefs.Enabled || prefs.MaxWorkingSteps != 6 || prefs.DefaultStepMode != "session" {
		t.Fatalf("默认工作流设置不符: %+v", prefs)
	}
	saved, err := store.SaveWorkflow(WorkflowPrefs{
		Enabled:          true,
		SuggestInChat:    false,
		MaxWorkingSteps:  4,
		DefaultStepMode:  "pinned",
		DefaultStepModel: "prov:m1",
		AutoPool:         []string{"prov:m1", " prov:m1 ", "", "prov:m2"},
		CustomModels:     []CustomModelTier{{Model: "relay/big", Tier: "strong"}, {Model: " ", Tier: "fast"}, {Model: "relay/x", Tier: "unknown"}},
	})
	if err != nil {
		t.Fatalf("保存失败: %v", err)
	}
	if saved.MaxWorkingSteps != 4 || len(saved.AutoPool) != 2 || len(saved.CustomModels) != 2 || saved.CustomModels[1].Tier != "balanced" {
		t.Fatalf("保存归一化不符: %+v", saved)
	}
	loaded, err := store.Workflow()
	if err != nil || loaded.DefaultStepModel != "prov:m1" || loaded.SuggestInChat {
		t.Fatalf("重新读取不符: %+v %v", loaded, err)
	}
	if _, err := store.SaveWorkflow(WorkflowPrefs{MaxWorkingSteps: 100, DefaultStepMode: "session"}); err == nil {
		t.Fatal("超过上限应校验失败")
	}
	if _, err := store.SaveWorkflow(WorkflowPrefs{MaxWorkingSteps: 3, DefaultStepMode: "pinned"}); err == nil {
		t.Fatal("固定模型模式缺模型应校验失败")
	}
}
