package live

import (
	"path/filepath"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/model"
)

func TestCompactStaleToolResults(t *testing.T) {
	big := strings.Repeat("甲", 4500)
	msgs := []model.Message{{Role: "system", Content: "sys"}}
	for i := 0; i < 10; i++ {
		msgs = append(msgs, model.Message{Role: "tool", CallID: "c", Content: big})
	}
	compactStaleToolResults(msgs, 8)
	// 最早的 2 条大输出应被精简，最近 8 条保持完整。
	if len([]rune(msgs[1].Content.(string))) >= 3000 {
		t.Fatalf("早期工具输出未被精简: len=%d", len([]rune(msgs[1].Content.(string))))
	}
	if len([]rune(msgs[2].Content.(string))) >= 3000 {
		t.Fatalf("第 2 条早期工具输出未被精简")
	}
	if msgs[3].Content.(string) != big {
		t.Fatalf("最近 8 条工具输出不应被裁剪")
	}
}

func TestLocalFileReadWriteWithoutProject(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "sub", "note.txt")
	resolved, err := resolveLocalPath(nil, target)
	if err != nil || resolved != target {
		t.Fatalf("绝对路径解析异常: %s %v", resolved, err)
	}
	change, err := writeLocalFile(target, target, "第一行\n")
	if err != nil || change.Kind != "created" {
		t.Fatalf("无项目直接写文件失败: %+v %v", change, err)
	}
	text, truncated, err := readLocalFile(target)
	if err != nil || truncated || text != "第一行\n" {
		t.Fatalf("无项目直接读文件失败: %q %v %v", text, truncated, err)
	}
	entries, err := listLocalDir(filepath.Join(dir, "sub"))
	if err != nil || len(entries) != 1 || entries[0].Name != "note.txt" {
		t.Fatalf("无项目列目录失败: %+v %v", entries, err)
	}
}
