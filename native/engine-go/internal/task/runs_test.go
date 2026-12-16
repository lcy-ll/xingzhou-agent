package task

import (
	"context"
	"errors"
	"testing"
	"time"
)

type burstRunner struct{}

func (burstRunner) Models() []Model { return []Model{{ID: "burst"}} }

func (burstRunner) Validate(string, *string) error { return nil }

func (burstRunner) Run(ctx context.Context, _ RunInput, emit func(Update)) error {
	emit(Update{ToolName: "read_file", ToolStatus: "running", ToolDetail: "README.md"})
	for i := 0; i < MaxEvents+3; i++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		emit(Update{Text: "点"})
	}
	emit(Update{ToolName: "read_file", ToolStatus: "completed"})
	return nil
}

func TestRecoverFromEventGap(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	service := New(ctx, burstRunner{})
	chat, err := service.CreateChat(nil)
	if err != nil {
		t.Fatal(err)
	}
	reply, err := service.Send(SendInput{ChatID: chat.ID, ClientMessageID: "one", Text: "长回复"})
	if err != nil {
		t.Fatal(err)
	}

	var snapshot TaskSnapshot
	for {
		snapshot, err = service.Snapshot(reply.Task.ID)
		if err != nil {
			t.Fatal(err)
		}
		if snapshot.Task.Status == "completed" {
			break
		}
		select {
		case <-service.Changed():
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
	}
	if snapshot.FirstAvailableSeq <= 1 || len([]rune(snapshot.AssistantMessage.Text)) != MaxEvents+3 {
		t.Fatalf("快照不完整: %+v", snapshot)
	}
	result, err := service.Result(reply.Task.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(result.ToolSteps) != 1 || result.ToolSteps[0].Detail != "README.md" || result.ToolSteps[0].Status != "completed" {
		t.Fatalf("滚动事件裁剪后仍应保留步骤详情: %+v", result.ToolSteps)
	}
	if snapshot.AssistantMessage.DurationMS == nil || snapshot.AssistantMessage.ToolStepCount != 1 {
		t.Fatalf("已完成轮次缺少用时或步骤数: %+v", snapshot.AssistantMessage)
	}

	_, err = service.Events(reply.Task.ID, 0, 1)
	var problem *Error
	if !errors.As(err, &problem) || problem.Code != "event_gap" {
		t.Fatalf("应报告事件缺口: %v", err)
	}
	page, err := service.Events(reply.Task.ID, snapshot.FirstAvailableSeq-1, 2)
	if err != nil || len(page.Events) != 2 || page.Events[0].Seq != snapshot.FirstAvailableSeq || !page.HasMore {
		t.Fatalf("裁剪后回放错误: %+v %v", page, err)
	}
	page, err = service.Events(reply.Task.ID, snapshot.LastSeq, 1)
	if err != nil || len(page.Events) != 0 || page.NextSeq != snapshot.LastSeq {
		t.Fatalf("从快照接续失败: %+v %v", page, err)
	}
}
