// models_file.go 负责 models.json 私有文件的安全读写、原子落盘与旧版凭据迁移。
package settings

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

const modelsFilename = "models.json"
const legacyCredentialsFilename = "credentials.json"
const maxModelsFileBytes = 8 * 1024 * 1024

type savedProvider struct {
	Provider
	APIKey      string `json:"apiKey,omitempty"`
	NeedsAPIKey bool   `json:"needsApiKey,omitempty"`
}

type modelsFile struct {
	Providers []savedProvider `json:"providers"`
}

type previousSettings struct {
	Providers []struct {
		Provider
		SecretRef string
	}
	Search *Search
}

// loadProfile 加载搜索配置与 models.json 中的模型提供商列表，必要时触发旧存储迁移。
func (s *Store) loadProfile() error {
	var previous previousSettings
	raw, err := s.db.Read("config", "settings")
	switch {
	case err == nil:
		if json.Unmarshal(raw, &previous) != nil {
			return errors.New("无法读取旧的模型和搜索设置")
		}
	case !errors.Is(err, sql.ErrNoRows):
		return err
	}
	s.search = previous.Search

	path := filepath.Join(s.db.ProfileDir(), modelsFilename)
	var local modelsFile
	err = readPrivateJSON(path, maxModelsFileBytes, &local)
	if errors.Is(err, os.ErrNotExist) {
		return s.migrateModels(previous)
	}
	if err != nil {
		return errors.New("无法读取 models.json，请检查文件格式和权限")
	}
	if local.Providers == nil || len(local.Providers) > maxProviders {
		return errors.New("models.json 需包含有效的 providers 列表")
	}
	seen := make(map[string]bool, len(local.Providers))
	for i := range local.Providers {
		provider := &local.Providers[i]
		base, err := validateProvider(&provider.Provider)
		if err != nil || !validKey(provider.APIKey) || provider.NeedsAPIKey && provider.APIKey != "" || seen[provider.ID] {
			return errors.New("models.json 含有无效或重复的提供商配置")
		}
		provider.Base = base
		seen[provider.ID] = true
	}
	s.providers = local.Providers
	return nil
}

// migrateModels 将旧版数据库配置与 credentials.json 合并迁移到统一的 models.json。
func (s *Store) migrateModels(previous previousSettings) error {
	if len(previous.Providers) == 0 {
		return nil
	}
	legacyPath := filepath.Join(s.db.ProfileDir(), legacyCredentialsFilename)
	var keys map[string]string
	err := readPrivateJSON(legacyPath, 1024*1024, &keys)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return errors.New("无法读取旧的本地密钥文件")
	}
	providers := make([]savedProvider, 0, len(previous.Providers))
	for _, old := range previous.Providers {
		key := keys[old.SecretRef]
		providers = append(providers, savedProvider{
			Provider: old.Provider, APIKey: key, NeedsAPIKey: old.SecretRef != "" && key == "",
		})
	}
	if err := s.saveModels(providers); err != nil {
		return err
	}
	// 文件落盘后再清理旧存储。中断时由已发布的 models.json 接管。
	if keys != nil {
		if err := os.Remove(legacyPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return errors.New("已迁移模型配置，但无法清理旧的本地密钥文件")
		}
	}
	return s.saveSearch(previous.Search)
}

// readPrivateJSON 以防符号链接和硬链接的方式读取当前用户私有的 JSON 文件，并强制收紧 0600 权限。
func readPrivateJSON(path string, limit int64, target any) error {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || !info.Mode().IsRegular() || int(stat.Uid) != os.Geteuid() || stat.Nlink != 1 {
		return errors.New("配置文件应为当前用户拥有的普通文件")
	}
	if info.Mode().Perm() != 0600 {
		if err := file.Chmod(0600); err != nil {
			return err
		}
	}
	raw, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || int64(len(raw)) > limit || json.Unmarshal(raw, target) != nil {
		return errors.New("配置文件格式无效")
	}
	return nil
}

// saveModels 通过临时文件写入、fsync 与原子重命名持久化 models.json，防止写半截损坏。
func (s *Store) saveModels(providers []savedProvider) error {
	if providers == nil {
		providers = []savedProvider{}
	}
	raw, err := json.MarshalIndent(modelsFile{Providers: providers}, "", "  ")
	if err != nil || len(raw)+1 > maxModelsFileBytes {
		return problem("credential_error", "模型配置无法保存或超过文件大小限制。")
	}
	dir := s.db.ProfileDir()
	directory, err := os.Open(dir)
	if err != nil {
		return problem("credential_error", "无法打开模型配置目录。")
	}
	defer directory.Close()
	file, err := os.CreateTemp(dir, ".models-*.tmp")
	if err != nil {
		return problem("credential_error", "无法创建临时模型配置文件。")
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(append(raw, '\n'))
	if err := errors.Join(writeErr, file.Sync(), file.Close()); err != nil {
		return problem("credential_error", "无法写入模型配置文件。")
	}
	if err := os.Rename(file.Name(), filepath.Join(dir, modelsFilename)); err != nil {
		return problem("credential_error", "无法替换 models.json。")
	}
	s.providers = providers
	if err := directory.Sync(); err != nil {
		return problem("credential_error", "无法确认模型配置已写入磁盘。")
	}
	return nil
}
