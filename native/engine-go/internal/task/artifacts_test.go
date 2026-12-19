package task

import (
	"context"
	"os"
	"path/filepath"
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

func TestArtifactsDiscoversCommandGeneratedFiles(t *testing.T) {
	svc := New(context.Background(), nil)
	projectDir := t.TempDir()
	projectID := "p1"
	svc.projects = append(svc.projects, Project{ID: projectID, Name: "demo", Path: projectDir})
	svc.chats["c1"] = &chatState{chat: Chat{ID: "c1", Title: "船长", ProjectID: &projectID}}
	started := time.Date(2026, 12, 19, 6, 56, 37, 0, time.UTC)
	duration := int64(75000)
	svc.runs["task_1"] = &runState{
		record:    Record{ID: "task_1", ChatID: "c1", ProjectID: &projectID, Status: "completed", CreatedAt: started},
		assistant: &Message{ID: "msg_1", DurationMS: &duration},
		result: Result{TaskID: "task_1", Files: []FileResult{
			{Path: "notes.md", AbsolutePath: filepath.Join(projectDir, "notes.md"), Change: "created", Undone: true},
		}},
	}
	write := func(rel, body string, mtime time.Time) {
		t.Helper()
		target := filepath.Join(projectDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(target), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(target, mtime, mtime); err != nil {
			t.Fatal(err)
		}
	}
	inWindow := started.Add(40 * time.Second)
	write("calculator_gen.html", "<html>calc</html>", inWindow)
	write("gen_calculator.py", "print('gen')", inWindow)
	write("old.html", "<html>old</html>", started.Add(-time.Hour))
	write("late.html", "<html>late</html>", started.Add(80*time.Second))
	write("node_modules/pkg/index.html", "<html>dep</html>", inWindow)
	write("notes.md", "# 已撤销", inWindow)
	write("docs/guide.md", "# 新文档", started.Add(50*time.Second))

	list, err := svc.Artifacts("c1")
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 2 {
		t.Fatalf("应发现命令生成的 2 个产物，实际 %d: %+v", len(list), list)
	}
	// 较新的 docs/guide.md 排在前面。
	if list[0].Path != "docs/guide.md" || list[0].Kind != "doc" {
		t.Fatalf("文档产物字段异常: %+v", list[0])
	}
	if list[1].Path != "calculator_gen.html" || list[1].Kind != "web" || list[1].TaskID != "task_1" || list[1].ProjectID != projectID {
		t.Fatalf("网页产物字段异常: %+v", list[1])
	}
	for _, item := range list {
		switch item.Path {
		case "gen_calculator.py", "old.html", "late.html", "node_modules/pkg/index.html", "notes.md":
			t.Fatalf("不应列出源码、时间窗外、依赖目录或已撤销文件: %+v", item)
		}
	}
}
