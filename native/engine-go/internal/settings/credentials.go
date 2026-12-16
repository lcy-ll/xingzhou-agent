package settings

import (
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"path/filepath"
	"syscall"
)

const credentialsFilename = "credentials.json"
const maxCredentialFileBytes = 1024 * 1024

// SQLite 的资料锁防止同一档案有多个引擎写入，Store.mu 保证进程内轮换顺序。
type credentialFile struct {
	path string
	keys map[string]string
}

func openCredentials(dir string) (*credentialFile, error) {
	store := &credentialFile{path: filepath.Join(dir, credentialsFilename), keys: make(map[string]string)}
	file, err := os.OpenFile(store.path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if errors.Is(err, os.ErrNotExist) {
		return store, nil
	}
	if err != nil {
		return nil, errors.New("无法打开本地密钥文件")
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("本地密钥文件需为普通文件")
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != os.Geteuid() || stat.Nlink != 1 {
		return nil, errors.New("本地密钥文件的所有者或链接状态无效")
	}
	if info.Mode().Perm() != 0600 {
		if err := file.Chmod(0600); err != nil {
			return nil, errors.New("无法收紧本地密钥文件权限")
		}
	}
	raw, err := io.ReadAll(io.LimitReader(file, maxCredentialFileBytes+1))
	if err != nil || len(raw) > maxCredentialFileBytes ||
		json.Unmarshal(raw, &store.keys) != nil || store.keys == nil {
		return nil, errors.New("本地密钥文件格式无效")
	}
	return store, nil
}

func (s *credentialFile) put(ref, key string) error {
	next := maps.Clone(s.keys)
	next[ref] = key
	return s.write(next)
}

func (s *credentialFile) remove(ref string) error {
	if _, exists := s.keys[ref]; !exists {
		return nil
	}
	next := maps.Clone(s.keys)
	delete(next, ref)
	return s.write(next)
}

// 回收写密钥成功、但更新 SQLite 引用前中断所留下的条目。
func (s *credentialFile) retain(providers []savedProvider) error {
	keep := make(map[string]string)
	for _, provider := range providers {
		if value, exists := s.keys[provider.SecretRef]; exists {
			keep[provider.SecretRef] = value
		}
	}
	if len(keep) == len(s.keys) {
		return nil
	}
	return s.write(keep)
}

func (s *credentialFile) write(next map[string]string) error {
	dir := filepath.Dir(s.path)
	directory, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer directory.Close()
	file, err := os.CreateTemp(dir, ".credentials-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	encodeErr := json.NewEncoder(file).Encode(next)
	if encodeErr != nil {
		file.Close()
		return encodeErr
	}
	if err := errors.Join(file.Sync(), file.Close()); err != nil {
		return err
	}
	if err := os.Rename(file.Name(), s.path); err != nil {
		return err
	}
	s.keys = next
	return directory.Sync()
}
