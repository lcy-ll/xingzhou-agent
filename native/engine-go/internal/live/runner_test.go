package live

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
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

func TestNeedsApprovalRules(t *testing.T) {
	proj := &task.Project{ID: "p1", Name: "demo", Path: t.TempDir()}
	noopApprove := func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil }
	base := task.RunInput{RequireApproval: true, Project: proj, Approve: noopApprove}

	// 项目内读取应直接放行
	if _, need := needsApproval(base, model.Function{Name: "read_file", Arguments: `{"path":"README.md"}`}); need {
		t.Fatal("项目内 read_file 不应弹窗审批")
	}
	// 联网搜索应直接放行
	if _, need := needsApproval(base, model.Function{Name: "web_search", Arguments: `{"query":"go"}`}); need {
		t.Fatal("web_search 不应弹窗审批")
	}
	// 项目外读取必须申请审批
	if req, need := needsApproval(base, model.Function{Name: "read_file", Arguments: `{"path":"../secret.txt"}`}); !need || req.Category != "local_read" {
		t.Fatalf("项目外 read_file 必须审批: need=%v req=%+v", need, req)
	}
	// 项目内写入也必须申请审批
	if req, need := needsApproval(base, model.Function{Name: "write_file", Arguments: `{"path":"a.txt","text":"hi"}`}); !need || req.Category != "write_file" {
		t.Fatalf("write_file 必须审批: need=%v req=%+v", need, req)
	}
	// 执行命令必须申请审批
	if req, need := needsApproval(base, model.Function{Name: "run_command", Arguments: `{"command":"git","args":["status"]}`}); !need || req.Category != "run_command" {
		t.Fatalf("run_command 必须审批: need=%v req=%+v", need, req)
	}
	// 完全访问模式下全部直接放行
	full := base
	full.RequireApproval = false
	if _, need := needsApproval(full, model.Function{Name: "run_command", Arguments: `{"command":"rm","args":["-rf","tmp"]}`}); need {
		t.Fatal("完全访问模式不应触发审批")
	}
}
