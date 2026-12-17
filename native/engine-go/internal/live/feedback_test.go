package live

import (
	"encoding/json"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/storage"
)

func TestRecordMessageFeedbackWritesLongMemory(t *testing.T) {
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	runner, err := New(db)
	if err != nil {
		t.Fatal(err)
	}
	text := "用户对 Bot「大肥鱼」的回答给出 😢（不满意）：「答案不够完整」"
	if err := runner.RecordMessageFeedback("", "correction", text); err != nil {
		t.Fatal(err)
	}
	loadRecords := func() []feedbackMemoryRecord {
		t.Helper()
		entries, err := db.Load(feedbackMemoryKind)
		if err != nil {
			t.Fatal(err)
		}
		out := make([]feedbackMemoryRecord, 0, len(entries))
		for _, entry := range entries {
			var rec feedbackMemoryRecord
			if json.Unmarshal(entry.Value, &rec) != nil {
				t.Fatalf("反馈记忆应为可解析的长期记忆结构: %s", string(entry.Value))
			}
			out = append(out, rec)
		}
		return out
	}
	records := loadRecords()
	if len(records) != 1 || records[0].Kind != "correction" || records[0].Scope != "" || !strings.Contains(records[0].Text, "😢") {
		t.Fatalf("期望写入 1 条全局纠正记忆，实际 %+v", records)
	}
	// 相同文本重复记录按同一条记忆去重。
	if err := runner.RecordMessageFeedback("", "correction", text); err != nil {
		t.Fatal(err)
	}
	if got := loadRecords(); len(got) != 1 {
		t.Fatalf("期望重复反馈不新增记忆条目，实际 %d 条", len(got))
	}
	// 项目范围反馈记录独立 Scope。
	scoped := "用户对 Bot「c」的回答给出 👍（满意）：「拆解清晰」"
	if err := runner.RecordMessageFeedback("/tmp/proj-x", "preference", scoped); err != nil {
		t.Fatal(err)
	}
	records = loadRecords()
	if len(records) != 2 {
		t.Fatalf("期望项目范围反馈另存一条，实际 %d 条", len(records))
	}
	found := false
	for _, rec := range records {
		if rec.Scope == "/tmp/proj-x" && rec.Kind == "preference" && strings.Contains(rec.Text, "拆解清晰") {
			found = true
		}
	}
	if !found {
		t.Fatalf("期望存在项目范围偏好记忆，实际 %+v", records)
	}
	// 超长与空文本被拒绝。
	if err := runner.RecordMessageFeedback("", "preference", ""); err == nil {
		t.Fatal("期望空反馈文本被拒绝")
	}
	if err := runner.RecordMessageFeedback("", "preference", strings.Repeat("长", 501)); err == nil {
		t.Fatal("期望超长反馈文本被拒绝")
	}
}
