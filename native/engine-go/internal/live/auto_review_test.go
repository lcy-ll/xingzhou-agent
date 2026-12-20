package live

import (
	"context"
	"testing"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
)

func TestAutoReviewPermissionSkipsSafeCallsAndKeepsRiskyApproval(t *testing.T) {
	proj := &task.Project{ID: "p1", Name: "demo", Path: t.TempDir()}
	base := task.RunInput{
		RequireApproval: true,
		AutoReview:      true,
		Project:         proj,
		Approve:         func(context.Context, task.ApprovalRequest) (bool, error) { return true, nil },
	}
	safeCalls := []model.Function{
		{Name: "write_file", Arguments: `{"path":"a.txt","text":"hi"}`},
		{Name: "edit_file", Arguments: `{"path":"a.txt","oldText":"a","newText":"b"}`},
		{Name: "apply_patch", Arguments: `{"operations":[{"action":"create","path":"b.txt","text":"x"}]}`},
		{Name: "run_command", Arguments: `{"command":"go","args":["test","./..."]}`},
		{Name: "run_command", Arguments: `{"command":"git","args":["status"]}`},
	}
	for _, call := range safeCalls {
		if req, need := needsApproval(base, call); need {
			t.Fatalf("自动审查应放行安全调用 %s，却被要求审批: %+v", call.Name, req)
		}
	}
	riskyCalls := []model.Function{
		{Name: "write_file", Arguments: `{"path":"../outside.txt","text":"hi"}`},
		{Name: "run_command", Arguments: `{"command":"rm","args":["-rf","/tmp/x"]}`},
		{Name: "run_command", Arguments: `{"command":"curl","args":["http://x"]}`},
		{Name: "read_file", Arguments: `{"path":"../secret.txt"}`},
		{Name: "mcp__danger", Arguments: `{}`},
	}
	for _, call := range riskyCalls {
		if _, need := needsApproval(base, call); !need {
			t.Fatalf("自动审查不应跳过高风险调用 %s", call.Name)
		}
	}
	// 关闭自动审查后，安全写入仍应走人工确认。
	off := base
	off.AutoReview = false
	if _, need := needsApproval(off, safeCalls[0]); !need {
		t.Fatal("未开启自动审查时项目内写入仍应要求审批")
	}
}
