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

var ErrEditorConflict = errors.New("文件已被其他操作修改，请重新打开后再编辑。")

type EditorDocument struct {
	Text     string `json:"text"`
	Revision string `json:"revision"`
	UndoID   string `json:"undoId,omitempty"`
}

func fileRevision(file Fingerprint) string {
	return fmt.Sprintf("%s:%x:%o", file.Identity, file.Digest, file.Mode)
}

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

func (m *Manager) OpenEditor(rootPath, key, rel string) (EditorDocument, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.editorDocument(rootPath, key, rel)
}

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
