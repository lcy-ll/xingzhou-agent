package workspace

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"unicode/utf8"
)

const MaxFileBytes = 256 * 1024

type Fingerprint struct {
	Identity string
	Digest   [32]byte
	Mode     fs.FileMode
}

type DirEntry struct {
	Name string `json:"name"`
	Kind string `json:"kind"`
}

func Resolve(path string) (string, string, error) {
	path, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", "", err
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return "", "", err
	}
	defer root.Close()
	info, err := root.Stat(".")
	if err != nil {
		return "", "", err
	}
	return path, identity(info), nil
}

func identity(info fs.FileInfo) string {
	stat := info.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%d:%d", stat.Dev, stat.Ino)
}

func openProject(path, key string) (*os.Root, error) {
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, err
	}
	info, err := root.Stat(".")
	if err != nil || identity(info) != key {
		root.Close()
		return nil, errors.New("项目目录身份已改变")
	}
	return root, nil
}

func segments(path string) ([]string, error) {
	if path == "" || !filepath.IsLocal(path) || filepath.Clean(path) != path || strings.ContainsAny(path, "\\\x00") {
		return nil, errors.New("路径必须是项目内的规范相对路径")
	}
	parts := strings.Split(path, "/")
	for _, part := range parts {
		lower := strings.ToLower(part)
		if lower == ".." || lower == ".git" || lower == ".hg" || lower == ".svn" ||
			lower == ".ssh" || lower == ".env" || strings.HasPrefix(lower, ".env.") ||
			strings.HasPrefix(lower, ".xingzhou-") {
			return nil, errors.New("路径受保护")
		}
	}
	return parts, nil
}

// 逐级打开并比对身份，工具只通过已固定的目录句柄访问目标。
func openDir(root *os.Root, parts []string) (*os.Root, error) {
	current, err := root.OpenRoot(".")
	if err != nil {
		return nil, err
	}
	for _, part := range parts {
		previous, err := current.Lstat(part)
		if err != nil || !previous.IsDir() || previous.Mode()&os.ModeSymlink != 0 {
			current.Close()
			return nil, errors.New("父目录不可用或是符号链接")
		}
		next, err := current.OpenRoot(part)
		current.Close()
		if err != nil {
			return nil, err
		}
		opened, err := next.Stat(".")
		if err != nil || !os.SameFile(previous, opened) {
			next.Close()
			return nil, errors.New("父目录在访问时发生变化")
		}
		current = next
	}
	return current, nil
}

func parent(root *os.Root, path string) (*os.Root, string, error) {
	parts, err := segments(path)
	if err != nil || path == "." {
		return nil, "", errors.New("文件路径无效")
	}
	dir, err := openDir(root, parts[:len(parts)-1])
	return dir, parts[len(parts)-1], err
}

// EnsureFileParent 为受管理的工作区在根目录内创建文件的父目录。
func EnsureFileParent(rootPath, key, rel string) error {
	if _, err := segments(rel); err != nil || rel == "." {
		return errors.New("文件路径无效")
	}
	root, err := openProject(rootPath, key)
	if err != nil {
		return err
	}
	defer root.Close()
	return root.MkdirAll(filepath.Dir(rel), 0755)
}

func current(dir *os.Root, name string) (Fingerprint, []byte, error) {
	info, err := dir.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		return Fingerprint{}, nil, nil
	}
	if err != nil || !info.Mode().IsRegular() {
		return Fingerprint{}, nil, errors.New("目标必须是普通文件")
	}
	if stat := info.Sys().(*syscall.Stat_t); stat.Nlink != 1 {
		return Fingerprint{}, nil, errors.New("目标有多个硬链接")
	}
	file, err := dir.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return Fingerprint{}, nil, err
	}
	defer file.Close()
	opened, err := file.Stat()
	if err != nil || !os.SameFile(opened, info) {
		return Fingerprint{}, nil, errors.New("目标在访问时发生变化")
	}
	data, err := io.ReadAll(io.LimitReader(file, MaxFileBytes+1))
	if err != nil || len(data) > MaxFileBytes || !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
		return Fingerprint{}, nil, errors.New("目标必须是最多 256 KiB 的 UTF-8 文本")
	}
	after, err := file.Stat()
	if err != nil || after.Size() != opened.Size() || !after.ModTime().Equal(opened.ModTime()) || after.Mode() != opened.Mode() {
		return Fingerprint{}, nil, errors.New("目标在读取时发生变化")
	}
	return Fingerprint{Identity: identity(info), Digest: sha256.Sum256(data), Mode: info.Mode().Perm()}, data, nil
}

func List(path, key, rel string) ([]DirEntry, error) {
	root, err := openProject(path, key)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	parts, err := segments(rel)
	if err != nil {
		return nil, err
	}
	dir, err := openDir(root, parts)
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	file, err := dir.Open(".")
	if err != nil {
		return nil, err
	}
	defer file.Close()
	entries, err := file.ReadDir(201)
	if err != nil && err != io.EOF {
		return nil, err
	}
	result := make([]DirEntry, 0, len(entries))
	for _, entry := range entries {
		if _, err := segments(entry.Name()); err != nil || entry.Type()&os.ModeSymlink != 0 {
			continue
		}
		kind := "file"
		if entry.IsDir() {
			kind = "directory"
		}
		result = append(result, DirEntry{Name: entry.Name(), Kind: kind})
	}
	return result, nil
}

func Read(path, key, rel string) (string, error) {
	root, err := openProject(path, key)
	if err != nil {
		return "", err
	}
	defer root.Close()
	dir, name, err := parent(root, rel)
	if err != nil {
		return "", err
	}
	defer dir.Close()
	fingerprint, data, err := current(dir, name)
	if err == nil && fingerprint.Identity == "" {
		err = fs.ErrNotExist
	}
	return string(data), err
}
