package live

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
)

func approvalInput(project *task.Project) task.RunInput {
	return task.RunInput{
		Project: project, RequireApproval: true,
		Approve: func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil },
	}
}

func TestApprovalPreviewWriteAndEdit(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "note.txt"), []byte("hello\nworld\n"), 0600); err != nil {
		t.Fatal(err)
	}
	project := &task.Project{ID: "p", Name: "demo", Path: dir}
	// 直接验证审批构造：write_file 新建预览与 edit_file 修改预览都带 unified diff。
	writeArgs := `{"path":"fresh.txt","text":"one\ntwo\n"}`
	req, need := needsApproval(approvalInput(project), model.Function{Name: "write_file", Arguments: writeArgs})
	if !need || req == nil {
		t.Fatalf("write_file 应触发审批")
	}
	if req.Preview == "" || !strings.Contains(req.Preview, "--- /dev/null") || !strings.Contains(req.Preview, "+one") {
		t.Fatalf("write_file 新建预览缺失或格式异常: %q", req.Preview)
	}

	editArgs := `{"path":"note.txt","oldText":"world","newText":"行舟"}`
	req, need = needsApproval(approvalInput(project), model.Function{Name: "edit_file", Arguments: editArgs})
	if !need || req == nil {
		t.Fatalf("edit_file 应触发审批")
	}
	if !strings.Contains(req.Preview, "--- a/note.txt") || !strings.Contains(req.Preview, "-world") || !strings.Contains(req.Preview, "+行舟") {
		t.Fatalf("edit_file 预览未体现修改: %q", req.Preview)
	}
}

func TestApprovalPreviewPatchOperations(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("alpha\nbeta\n"), 0600); err != nil {
		t.Fatal(err)
	}
	project := &task.Project{ID: "p", Name: "demo", Path: dir}
	text := "created\n"
	preview := previewPatchOperations(project, []patchOperation{
		{Action: "create", Path: "b.txt", Text: &text},
		{Action: "update", Path: "a.txt", Edits: []fileEditHunk{{OldText: "beta", NewText: "gamma"}}},
		{Action: "delete", Path: "a.txt"},
	})
	for _, want := range []string{"+++ b/b.txt", "+created", "-beta", "+gamma", "--- a/a.txt"} {
		if !strings.Contains(preview, want) {
			t.Fatalf("补丁预览缺少 %q: %q", want, preview)
		}
	}
}

func TestApprovalPreviewBinarySkipped(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "bin.dat"), []byte{0, 1, 2, 3}, 0600); err != nil {
		t.Fatal(err)
	}
	if got := previewWriteFile(filepath.Join(dir, "bin.dat"), "bin.dat", "text"); got != "" {
		t.Fatalf("二进制文件不应生成文本预览，实际 %q", got)
	}
}
