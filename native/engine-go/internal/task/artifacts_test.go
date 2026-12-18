package task

import (
	"context"
	"testing"
	"time"
)

func TestArtifactsFiltersAndKeepsLatest(t *testing.T) {
	svc := New(context.Background(), nil)
	svc.chats["c1"] = &chatState{chat: Chat{ID: "c1", Title: "demo"}}
	projectID := "p1"
	added, removed := 3, 1
	svc.runs["task_1"] = &runState{
		record: Record{ID: "task_1", ChatID: "c1", ProjectID: &projectID, CreatedAt: time.Date(2026, 12, 18, 10, 0, 0, 0, time.UTC)},
		result: Result{TaskID: "task_1", Files: []FileResult{
			{Path: "site/index.html", AbsolutePath: "/p/site/index.html", Change: "created", Added: &added, Removed: &removed},
			{Path: "src/main.go", AbsolutePath: "/p/src/main.go", Change: "created"},
		}},
	}
	svc.runs["task_2"] = &runState{
		record: Record{ID: "task_2", ChatID: "c1", ProjectID: &projectID, CreatedAt: time.Date(2026, 12, 18, 11, 0, 0, 0, time.UTC)},
		result: Result{TaskID: "task_2", Files: []FileResult{
			{Path: "site/index.html", AbsolutePath: "/p/site/index.html", Change: "modified", Added: &added},
			{Path: "notes.md", AbsolutePath: "/p/notes.md", Change: "created"},
			{Path: "gone.html", AbsolutePath: "/p/gone.html", Change: "created", Undone: true},
		}},
	}
	spec := "slides\n"
	svc.runs["task_3"] = &runState{
		record: Record{ID: "task_3", ChatID: "c1", ProjectID: &projectID, CreatedAt: time.Date(2026, 12, 18, 9, 0, 0, 0, time.UTC)},
		result: Result{TaskID: "task_3", Files: []FileResult{{Path: "deck.pptx", AbsolutePath: "/p/deck.pptx", Change: "modified"}}},
	}
	_ = spec
	list, err := svc.Artifacts("c1")
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 3 {
		t.Fatalf("应返回 3 个独立产物，实际 %d: %+v", len(list), list)
	}
	if list[0].Path != "notes.md" || list[0].Kind != "doc" || list[0].Title != "notes.md" {
		t.Fatalf("文档产物字段异常: %+v", list[0])
	}
	if list[1].Path != "site/index.html" || list[1].TaskID != "task_2" || list[1].Kind != "web" {
		t.Fatalf("最新版本应保留 task_2: %+v", list[1])
	}
	if list[2].Path != "deck.pptx" || list[2].Kind != "slide" {
		t.Fatalf("幻灯片产物字段异常: %+v", list[2])
	}
	for _, item := range list {
		if item.Path == "gone.html" || item.Path == "src/main.go" {
			t.Fatalf("已撤销产物或源码文件不应列出: %+v", item)
		}
	}
	if _, err := svc.Artifacts("missing"); err == nil {
		t.Fatal("不存在的会话应返回错误")
	}
}
