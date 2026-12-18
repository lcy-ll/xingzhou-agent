// soul_memory_test.go 验证灵魂文档渲染与长期记忆存取、注入和凭据拦截。
package live

import (
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

func TestRenderSoulDefaultsAndOverrides(t *testing.T) {
	soul := renderSoul(task.RunInput{BotName: "大肥鱼"}, settings.Agent{})
	for _, want := range []string{"我是大肥鱼", "我叫他船长", "认账要快", "不说客服腔"} {
		if !strings.Contains(soul, want) {
			t.Fatalf("灵魂缺少 %q", want)
		}
	}
	for _, reject := range []string{"老大", "亲手做的", "性子沉稳", "remember", "recall_memory"} {
		if strings.Contains(soul, reject) {
			t.Fatalf("默认灵魂不应包含个人称呼或作者偏好 %q", reject)
		}
	}
	if strings.Contains(soul, "{{") {
		t.Fatal("灵魂仍有未替换变量")
	}
	custom := renderSoul(task.RunInput{TeamRole: "审查代码"}, settings.Agent{UserAddress: "老板", Personality: "我说话直，专挑毛病。"})
	for _, want := range []string{"我是行舟", "我叫他老板", "审查代码", "专挑毛病"} {
		if !strings.Contains(custom, want) {
			t.Fatalf("自定义灵魂缺少 %q", want)
		}
	}
}

func TestLongMemoryRoundTrip(t *testing.T) {
	db, err := storage.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	r := &Runner{db: db}
	if _, err := r.saveLongMemory("", "preference", "用户不接受绑卡的免费方案"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.saveLongMemory("/tmp/proj", "correction", "改完必须跑测试再汇报"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.saveLongMemory("", "fact", "api_key=sk-secret"); err == nil {
		t.Fatal("凭据类记忆应被拒绝")
	}
	prompt := r.memoryPromptText("/tmp/proj")
	if !strings.Contains(prompt, "[偏好] 用户不接受绑卡") || !strings.Contains(prompt, "[纠正] 改完必须跑测试") {
		t.Fatalf("注入文本不对：%s", prompt)
	}
	if other := r.memoryPromptText("/tmp/other"); strings.Contains(other, "改完必须跑测试") {
		t.Fatal("项目记忆不应串到其他项目")
	}
	if global := r.memoryPromptText(""); strings.Contains(global, "改完必须跑测试") || !strings.Contains(global, "用户不接受绑卡") {
		t.Fatalf("未指定项目时应只注入全局记忆，实际：%s", global)
	}
	if leaked, _ := r.searchLongMemories("", "跑测试"); len(leaked) != 0 {
		t.Fatalf("未指定项目时 recall 不应检索到项目记忆：%v", leaked)
	}
	found, err := r.searchLongMemories("/tmp/proj", "绑卡")
	if err != nil || len(found) != 1 {
		t.Fatalf("检索结果不对：%v %v", found, err)
	}
	if err := r.forgetLongMemory(found[0].ID); err != nil {
		t.Fatal(err)
	}
	if again, _ := r.searchLongMemories("/tmp/proj", "绑卡"); len(again) != 0 {
		t.Fatal("删除后仍能检索到")
	}
}
