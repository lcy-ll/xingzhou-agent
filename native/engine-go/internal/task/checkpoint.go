// 文件单步撤销与会话分叉回滚：支持按任务单文件撤销以及分叉会话时逆序回滚后续改动。
package task

import "xingzhou-agent/native/engine-go/internal/workspace"

// UndoFile 加锁撤销指定任务对单个文件的改动，更新结果快照并追加 task.undo 事件。
func (s *Service) UndoFile(id, path string) (Result, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	r := s.runs[id]
	manager, ok := s.runner.(interface{ WorkspaceFiles() *workspace.Manager })
	if r == nil || !ok || path == "" {
		return Result{}, fail("invalid_params", "请指定任务和文件。")
	}
	if r.chat.active != nil {
		return Result{}, fail("busy", "请等待当前任务结束。")
	}
	project, rel, err := s.editorLocation(EditorInput{TaskID: id, ChatID: r.chat.chat.ID, Path: path})
	if err != nil {
		return Result{}, editorError(err)
	}
	files := manager.WorkspaceFiles()
	if err := files.UndoFile(id, project.Path, project.DirectoryKey, rel); err != nil {
		return Result{}, fail("undo_conflict", err.Error())
	}
	state, err := files.UndoState(id)
	if err != nil {
		return Result{}, err
	}
	r.result.Undo = state
	r.result.Files = append([]FileResult{}, r.result.Files...)
	for i, f := range r.result.Files {
		if f.Path == path {
			r.result.Files[i].Undone = true
		}
	}
	err = s.appendEvent(r, "task.undo", map[string]string{"status": state, "path": path})
	return r.result, err
}

// checkpoint 在持有 s.mu 下定位分叉目标轮次；若 rollback 为真则逆序撤销该轮之后的可用任务改动。
func (s *Service) checkpoint(src *chatState, at string, rollback bool) (int, error) {
	if at == "" {
		return len(src.messages), nil
	}
	if src.active != nil {
		return 0, fail("busy", "请等待当前任务结束。")
	}
	for i := 1; i < len(src.messages); i += 2 {
		if src.messages[i].TaskID != at {
			continue
		}
		if rollback {
			for j := len(src.messages) - 1; j > i; j -= 2 {
				id := src.messages[j].TaskID
				r := s.runs[id]
				if r.result.Undo != "available" {
					continue
				}
				if _, err := s.undoLocked(id); err != nil {
					return 0, fail("undo_conflict", "已停止回滚，先前已撤销的轮次会保留。"+err.Error())
				}
			}
		}
		return i + 1, nil
	}
	return 0, fail("not_found", "未找到分叉轮次。")
}
