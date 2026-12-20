package workflows

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/storage"
)

func openTestStore(t *testing.T) *Store {
	t.Helper()
	db, err := storage.Open(filepath.Join(t.TempDir(), "profile"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	return NewStore(db)
}

func TestWorkflowApprovalLifecycle(t *testing.T) {
	store := openTestStore(t)
	const yamlV1 = "name: 审批流程\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: end\n"
	wf, err := store.Create("审批流程", yamlV1, "local")
	if err != nil {
		t.Fatalf("创建失败: %v", err)
	}
	if _, _, err := store.EnsureApproved(wf.ID); !errors.Is(err, ErrWorkflowNotApproved) {
		t.Fatalf("未批准时应返回 ErrWorkflowNotApproved，实际: %v", err)
	}
	approved, err := store.Approve(wf.ID)
	if err != nil {
		t.Fatalf("批准失败: %v", err)
	}
	if approved.ApprovedHash != wf.Hash || approved.ApprovedHash == "" {
		t.Fatalf("批准后 approved_hash 应等于 hash: %+v", approved)
	}
	wf2, def, err := store.EnsureApproved(wf.ID)
	if err != nil || def == nil || len(def.Steps) != 1 || wf2.ID != wf.ID {
		t.Fatalf("批准后应可启动: %v / %+v", err, def)
	}
	// 修改 YAML 后 hash 变化，需要重新批准。
	newYAML := strings.Replace(yamlV1, "name: 审批流程", "name: 审批流程 v2", 1)
	if _, err := store.Update(wf.ID, "", &newYAML, nil); err != nil {
		t.Fatalf("更新失败: %v", err)
	}
	if _, _, err := store.EnsureApproved(wf.ID); !errors.Is(err, ErrWorkflowNotApproved) {
		t.Fatalf("修改后应重新要求批准，实际: %v", err)
	}
	if _, err := store.Approve("wf_missing"); !errors.Is(err, ErrWorkflowNotFound) {
		t.Fatalf("未知工作流批准应返回 ErrWorkflowNotFound，实际: %v", err)
	}
	if _, _, err := store.EnsureApproved("wf_missing"); !errors.Is(err, ErrWorkflowNotFound) {
		t.Fatalf("未知工作流校验应返回 ErrWorkflowNotFound，实际: %v", err)
	}
	// 停用后不可启动。
	if _, err := store.Update(wf.ID, "", nil, boolPtr(false)); err != nil {
		t.Fatalf("停用失败: %v", err)
	}
	if _, err := store.Approve(wf.ID); err != nil {
		t.Fatalf("停用后批准不应报错: %v", err)
	}
	if _, _, err := store.EnsureApproved(wf.ID); !errors.Is(err, ErrWorkflowNotApproved) {
		t.Fatalf("停用后应不可启动，实际: %v", err)
	}
	if err := store.Delete(wf.ID); err != nil {
		t.Fatalf("删除失败: %v", err)
	}
	if _, err := store.Get(wf.ID); !errors.Is(err, ErrWorkflowNotFound) {
		t.Fatalf("删除后应返回 ErrWorkflowNotFound，实际: %v", err)
	}
}

func boolPtr(v bool) *bool { return &v }

func TestTaskSnapshotAndStatePersistence(t *testing.T) {
	store := openTestStore(t)
	def := linearDef(t)
	state, err := StartTask(def, baseTime)
	if err != nil {
		t.Fatalf("启动状态失败: %v", err)
	}
	task, err := store.CreateTask(TaskCreate{
		WorkflowID:  "wf_demo",
		Definition:  def,
		ProjectPath: "/tmp/demo",
		Title:       "实现登录修复",
		Text:        "修复登录页崩溃",
		State:       state,
		Now:         baseTime,
	})
	if err != nil {
		t.Fatalf("创建任务失败: %v", err)
	}
	if task.ID == "" || task.Status != TaskStatusRunning || task.WorkflowHash == "" || task.Title != "实现登录修复" {
		t.Fatalf("任务记录异常: %+v", task)
	}
	if task.ProjectPath == nil || *task.ProjectPath != "/tmp/demo" {
		t.Fatalf("项目路径未写入: %+v", task.ProjectPath)
	}
	if task.PinsJSON != "[]" || task.PermissionJSON != "{}" {
		t.Fatalf("默认 JSON 字段异常: pins=%q perm=%q", task.PinsJSON, task.PermissionJSON)
	}

	got, err := store.GetTask(task.ID)
	if err != nil {
		t.Fatalf("读取任务失败: %v", err)
	}
	snapshotDef, err := ParseDefinitionJSON(got.WorkflowSnapshotJSON)
	if err != nil || len(snapshotDef.Steps) != 2 || snapshotDef.Steps[0].ID != "a" {
		t.Fatalf("快照定义解析异常: %v / %+v", err, snapshotDef)
	}
	parsedState, err := ParseTaskState(got)
	if err != nil || parsedState.Status != TaskStatusRunning || len(parsedState.Rounds) != 1 {
		t.Fatalf("状态解析异常: %v / %+v", err, parsedState)
	}

	// 推进状态并保存，确认 status 顶层字段与 state_json 同步。
	if err := Report(parsedState, snapshotDef, ReportInput{RoundID: "r1_a", Outcome: "ok"}, baseTime.Add(time.Minute)); err != nil {
		t.Fatalf("状态推进失败: %v", err)
	}
	saved, err := store.SaveTaskState(task.ID, parsedState)
	if err != nil {
		t.Fatalf("保存状态失败: %v", err)
	}
	if saved.Status != TaskStatusRunning {
		t.Fatalf("保存后 status 不符: %s", saved.Status)
	}
	savedState, err := ParseTaskState(saved)
	if err != nil || len(savedState.Rounds) != 2 || savedState.Rounds[0].Status != RoundDone {
		t.Fatalf("保存后状态不符: %v / %+v", err, savedState)
	}

	if _, err := store.SaveTaskState("wt_missing", parsedState); !errors.Is(err, ErrTaskNotFound) {
		t.Fatalf("不存在的任务保存应返回 ErrTaskNotFound，实际: %v", err)
	}
	if _, err := store.GetTask("wt_missing"); !errors.Is(err, ErrTaskNotFound) {
		t.Fatalf("不存在的任务读取应返回 ErrTaskNotFound，实际: %v", err)
	}
	if err := store.DeleteTask(task.ID); err != nil {
		t.Fatalf("删除任务失败: %v", err)
	}
	if _, err := store.GetTask(task.ID); !errors.Is(err, ErrTaskNotFound) {
		t.Fatalf("删除后应返回 ErrTaskNotFound，实际: %v", err)
	}
}

func TestParseTaskStateEmptyAndInvalid(t *testing.T) {
	st, err := ParseTaskState(Task{})
	if err != nil || st.Arrows == nil {
		t.Fatalf("空状态应返回带 Arrows 的默认状态: %v / %+v", err, st)
	}
	if _, err := ParseTaskState(Task{StateJSON: "{bad"}); !errors.Is(err, ErrTaskStateInvalid) {
		t.Fatalf("损坏 JSON 应返回 ErrTaskStateInvalid，实际: %v", err)
	}
	if _, err := ParseDefinitionJSON(""); !errors.Is(err, ErrInvalidDefinition) {
		t.Fatalf("空快照应返回 ErrInvalidDefinition，实际: %v", err)
	}
	if _, err := ParseDefinitionJSON("{bad"); !errors.Is(err, ErrInvalidDefinition) {
		t.Fatalf("损坏快照应返回 ErrInvalidDefinition，实际: %v", err)
	}
}
