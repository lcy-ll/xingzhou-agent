// 任务与会话文件编辑桥接：将前端 editor.* IPC 请求定位到合法项目或本地工作区并委托 workspace 执行。
package task

import (
	"errors"
	"io/fs"
	"path/filepath"

	"xingzhou-agent/native/engine-go/internal/workspace"
)

// EditorInput 封装前端文件编辑器的目标会话/任务、路径、乐观锁版本、内容与撤销标识。
type EditorInput struct {
	ChatID   string `json:"chatId"`
	TaskID   string `json:"taskId"`
	Path     string `json:"path"`
	Revision string `json:"revision"`
	Text     string `json:"text"`
	UndoID   string `json:"undoId"`
}

// EditFile 加锁解析目标文件所在工作区并执行列目录、打开、预览差异、保存或撤销操作。
func (s *Service) EditFile(method string, input EditorInput) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	runner, ok := s.runner.(interface{ WorkspaceFiles() *workspace.Manager })
	if s.db == nil || !ok {
		return nil, fail("unsupported", "当前模式不支持本地文件编辑。")
	}
	project, rel, err := s.editorLocation(input)
	if errors.Is(err, fs.ErrNotExist) && method == "editor.list" {
		return []workspace.DirEntry{}, nil
	}
	if err != nil {
		return nil, editorError(err)
	}
	manager := runner.WorkspaceFiles()
	var result any
	switch method {
	case "editor.list":
		result, err = workspace.List(project.Path, project.DirectoryKey, rel)
	case "editor.open":
		result, err = manager.OpenEditor(project.Path, project.DirectoryKey, rel)
	case "editor.preview":
		var change workspace.Change
		change, err = workspace.PreviewEditor(project.Path, project.DirectoryKey, rel, input.Revision, input.Text)
		if err == nil {
			result = workspace.DescribeDiff(change)
		}
	case "editor.save":
		result, err = manager.SaveEditor(s.ctx, project.Path, project.DirectoryKey, rel, input.Revision, input.Text)
	case "editor.undo":
		result, err = manager.UndoEditor(project.Path, project.DirectoryKey, rel, input.UndoID)
	default:
		return nil, fail("unsupported", "不支持此编辑操作。")
	}
	if err != nil {
		return nil, editorError(err)
	}
	return result, nil
}

// editorLocation 在持有 s.mu 下校验会话、任务产物归属与工作区身份，返回项目根信息与安全相对路径。
func (s *Service) editorLocation(input EditorInput) (Project, string, error) {
	chat := s.chats[input.ChatID]
	if chat == nil {
		return Project{}, "", fail("not_found", "未找到此文件所属的聊天。")
	}
	projectID := chat.chat.ProjectID
	rel := input.Path
	var absolute string
	if input.TaskID != "" {
		run := s.runs[input.TaskID]
		if run == nil || run.record.ChatID != input.ChatID {
			return Project{}, "", fail("not_found", "未找到此文件所属的任务。")
		}
		projectID = run.record.ProjectID
		found := false
		for _, file := range run.result.Files {
			if file.Path == input.Path {
				found = true
				absolute = file.AbsolutePath
				break
			}
		}
		if !found {
			return Project{}, "", fail("not_found", "未找到此任务记录的文件。")
		}
		if absolute == "" && filepath.IsAbs(rel) {
			absolute = rel
		}
	}
	var project Project
	if projectID == nil {
		local := filepath.Clean(s.localWorkspace(chat.chat))
		path, key, err := workspace.Resolve(local)
		if err != nil {
			return Project{}, "", err
		}
		if chat.chat.WorkspaceDir != "" {
			if path != local {
				return Project{}, "", fail("workspace_error", "聊天工作区目录已变化。")
			}
		} else {
			profile, err := filepath.EvalSymlinks(s.db.ProfileDir())
			relative, relErr := filepath.Rel(s.db.ProfileDir(), local)
			if err != nil || relErr != nil || path != filepath.Join(profile, relative) {
				return Project{}, "", fail("workspace_error", "聊天工作区目录已变化。")
			}
		}
		project = Project{Path: path, DirectoryKey: key}
	} else if registered := s.project(projectID); registered != nil {
		project = *registered
	} else {
		return Project{}, "", fail("not_found", "此文件所属的项目已移除。")
	}
	if absolute != "" {
		var err error
		rel, err = filepath.Rel(project.Path, absolute)
		if err != nil || !filepath.IsLocal(rel) {
			return Project{}, "", fail("invalid_params", "可以在行舟内编辑工作区中的文本文件。")
		}
	}
	if rel == "" {
		rel = "."
	}
	return project, rel, nil
}

// editorError 将底层工作区与文件系统错误映射为前端可识别的协议错误码。
func editorError(err error) error {
	var known *Error
	switch {
	case errors.As(err, &known):
		return known
	case errors.Is(err, workspace.ErrEditorConflict):
		return fail("file_conflict", err.Error())
	case errors.Is(err, fs.ErrNotExist):
		return fail("not_found", "此文件或工作区已不存在。")
	default:
		return fail("workspace_error", "文件操作失败。请检查路径、权限与文本格式（最多 256 KiB）。")
	}
}
