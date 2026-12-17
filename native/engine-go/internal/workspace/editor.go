// 工作区文件编辑器：基于文件指纹提供乐观锁打开、变更预览、带撤销日志的保存与单步撤销。
package workspace

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"strings"
	"unicode/utf8"
)

const editorPrefix = "edit_"

// ErrEditorConflict 表示编辑或撤销期间磁盘文件指纹已发生变化，需重新加载。
var ErrEditorConflict = errors.New("文件已被其他操作修改，请重新打开后再编辑。")

// EditorDocument 表示返回给前端编辑器的文件内容、乐观锁版本 revision 与可撤销标识。
type EditorDocument struct {
	Text     string `json:"text"`
	Revision string `json:"revision"`
	UndoID   string `json:"undoId,omitempty"`
}

// fileRevision 将文件 inode 身份、内容摘要与权限位编码为乐观锁版本号。
func fileRevision(file Fingerprint) string {
	return fmt.Sprintf("%s:%x:%o", file.Identity, file.Digest, file.Mode)
}

// editorFile 通过固定项目根句柄读取已存在的目标文本文件及其当前指纹。
func editorFile(rootPath, key, rel string) (Fingerprint, []byte, error) {
	root, err := openProject(rootPath, key)
	if err != nil {
		return Fingerprint{}, nil, err
	}
	defer root.Close()
	dir, name, err := parent(root, rel)
	if err != nil {
		return Fingerprint{}, nil, err
	}
	defer dir.Close()
	file, text, err := current(dir, name)
	if err == nil && file.Identity == "" {
		err = fs.ErrNotExist
	}
	return file, text, err
}

// OpenEditor 加锁读取文件内容、当前版本号及最近一次匹配的编辑器撤销 ID。
func (m *Manager) OpenEditor(rootPath, key, rel string) (EditorDocument, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.editorDocument(rootPath, key, rel)
}

// editorDocument 在持有 m.mu 的前提下组装编辑器文档快照并检查是否允许撤销。
func (m *Manager) editorDocument(rootPath, key, rel string) (EditorDocument, error) {
	file, text, err := editorFile(rootPath, key, rel)
	if err != nil {
		return EditorDocument{}, err
	}
	last, err := m.owner(ownerKey(key, rel))
	if err != nil {
		return EditorDocument{}, err
	}
	doc := EditorDocument{Text: string(text), Revision: fileRevision(file)}
	if last.After == file && strings.HasPrefix(last.TaskID, editorPrefix) {
		doc.UndoID = last.TaskID
	}
	return doc, nil
}

// PreviewEditor 校验待保存文本与乐观锁版本，返回不落盘的修改前后 Change 对象。
func PreviewEditor(rootPath, key, rel, revision, text string) (Change, error) {
	if len(text) > MaxFileBytes || !utf8.ValidString(text) || strings.ContainsRune(text, 0) {
		return Change{}, errors.New("编辑内容必须是最多 256 KiB 的 UTF-8 文本")
	}
	file, before, err := editorFile(rootPath, key, rel)
	if err != nil {
		return Change{}, err
	}
	if fileRevision(file) != revision {
		return Change{}, ErrEditorConflict
	}
	return Change{Path: rel, Kind: "modified", Before: string(before), After: text}, nil
}

// SaveEditor 在校验乐观锁版本后以独立 edit_ 日志条目原子落盘，并返回最新文档快照。
func (m *Manager) SaveEditor(ctx context.Context, rootPath, key, rel, revision, text string) (EditorDocument, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if revision == "" {
		return EditorDocument{}, ErrEditorConflict
	}
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return EditorDocument{}, err
	}
	if _, err := m.write(ctx, editorPrefix+hex.EncodeToString(random[:]), rootPath, key, rel, text, revision); err != nil {
		return EditorDocument{}, err
	}
	return m.editorDocument(rootPath, key, rel)
}

// UndoEditor 校验撤销 ID 仍指向当前文件最新状态后执行回滚，并返回恢复后的文档快照。
func (m *Manager) UndoEditor(rootPath, key, rel, id string) (EditorDocument, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	doc, err := m.editorDocument(rootPath, key, rel)
	if err != nil {
		return EditorDocument{}, err
	}
	if id == "" || doc.UndoID != id {
		return EditorDocument{}, ErrEditorConflict
	}
	if err := m.undo(id, rootPath, key); err != nil {
		return EditorDocument{}, err
	}
	return m.editorDocument(rootPath, key, rel)
}
