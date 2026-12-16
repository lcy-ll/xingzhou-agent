package settings

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"time"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/search"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

type Model struct {
	ID                string   `json:"id"`
	Name              string   `json:"name"`
	SupportsImage     bool     `json:"supportsImage"`
	SupportsReasoning bool     `json:"supportsReasoning,omitempty"`
	ReasoningEffort   string   `json:"reasoningEffort,omitempty"`
	ReasoningLevels   []string `json:"reasoningLevels,omitempty"`
	ContextWindow     int      `json:"contextWindow,omitempty"`
	MaxOutputTokens   int      `json:"maxOutputTokens,omitempty"`
}

type Provider struct {
	ID     string  `json:"id"`
	Name   string  `json:"name"`
	Base   string  `json:"baseUrl"`
	Models []Model `json:"models"`
}

type ProviderView struct {
	Provider
	HasAPIKey   bool `json:"hasApiKey"`
	NeedsAPIKey bool `json:"needsApiKey,omitempty"`
}

type ProviderInput struct {
	Provider
	APIKey   string `json:"apiKey"`
	ClearKey bool   `json:"clearApiKey"`
}

type ProbeInput struct {
	ID     string `json:"id"`
	Base   string `json:"baseUrl"`
	APIKey string `json:"apiKey"`
}

type Search struct {
	Enabled  bool   `json:"enabled"`
	Provider string `json:"provider"`
}

type View struct {
	Providers         []ProviderView `json:"providers"`
	Search            Search         `json:"search"`
	CredentialStorage string         `json:"credentialStorage"`
	EnvironmentModel  bool           `json:"environmentModel"`
}

type savedProvider struct {
	Provider
	SecretRef string
}

type saved struct {
	Providers []savedProvider
	Search    *Search
}

type Store struct {
	mu            sync.RWMutex
	db            *storage.DB
	secrets       *credentialFile
	data          saved
	env           Model
	envBase       string
	envKey        string
	searchURL     string
	searchKey     string
	searchDefault Search
}

func New(db *storage.DB) (*Store, error) {
	secrets, err := openCredentials(db.ProfileDir())
	if err != nil {
		return nil, err
	}
	s := &Store{db: db, secrets: secrets}
	key := os.Getenv("XINGZHOU_SEARCH_API_KEY")
	s.searchDefault = Search{Enabled: true, Provider: "bing"}
	if provider := strings.TrimSpace(os.Getenv("XINGZHOU_SEARCH_PROVIDER")); provider != "" {
		s.searchDefault.Enabled = provider != "off"
		if s.searchDefault.Enabled {
			s.searchDefault.Provider = provider
		}
	} else if key != "" {
		s.searchDefault.Provider = "brave"
	}
	s.searchURL = strings.TrimSpace(os.Getenv("XINGZHOU_SEARCH_URL"))
	s.searchKey = key
	s.env.ID = strings.TrimSpace(os.Getenv("XINGZHOU_MODEL_NAME"))
	s.env.Name = s.env.ID
	s.env.SupportsImage = os.Getenv("XINGZHOU_MODEL_SUPPORTS_IMAGE") == "1"
	s.envBase = strings.TrimSpace(os.Getenv("XINGZHOU_MODEL_BASE_URL"))
	s.envKey = os.Getenv("XINGZHOU_MODEL_API_KEY")
	if s.envBase == "" {
		s.envBase = model.DefaultBase
	}
	if s.env.ID != "" {
		if _, err := model.New(s.envBase, s.envKey); err != nil {
			return nil, err
		}
	}
	raw, err := db.Read("config", "settings")
	if err == nil {
		if err := json.Unmarshal(raw, &s.data); err != nil {
			return nil, errors.New("无法读取模型和搜索设置")
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if err := s.secrets.retain(s.data.Providers); err != nil {
		return nil, errors.New("无法整理本地密钥文件")
	}
	return s, nil
}

func (s *Store) searchSettings() Search {
	if s.data.Search != nil {
		return *s.data.Search
	}
	return s.searchDefault
}

func (s *Store) Get() View {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.view()
}

func (s *Store) view() View {
	val := View{Providers: make([]ProviderView, 0, len(s.data.Providers)), Search: s.searchSettings(),
		CredentialStorage: "file", EnvironmentModel: s.env.ID != ""}
	for _, provider := range s.data.Providers {
		hasKey := s.secrets.keys[provider.SecretRef] != ""
		val.Providers = append(val.Providers, ProviderView{Provider: provider.Provider,
			HasAPIKey: hasKey, NeedsAPIKey: provider.SecretRef != "" && !hasKey})
	}
	return val
}

func (s *Store) SaveProvider(input ProviderInput) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	base, err := validateProvider(&input.Provider)
	if err != nil {
		return View{}, err
	}
	if !validKey(input.APIKey) || input.APIKey != "" && input.ClearKey {
		return View{}, problem("invalid_params", "密钥格式或操作无效。")
	}
	previous, index := s.provider(input.ID)
	if index < 0 && len(s.data.Providers) >= 20 {
		return View{}, problem("capacity_exceeded", "最多保存 20 个提供商。")
	}
	input.Base = base
	current := savedProvider{Provider: input.Provider, SecretRef: previous.SecretRef}
	switch {
	case input.APIKey != "":
		var unique [16]byte
		if _, err := rand.Read(unique[:]); err != nil {
			return View{}, problem("internal_error", "无法生成密钥存储标识。")
		}
		current.SecretRef = "local-" + hex.EncodeToString(unique[:])
		if err := s.secrets.put(current.SecretRef, input.APIKey); err != nil {
			return View{}, problem("credential_error", "无法保存本地密钥文件。")
		}
	case input.ClearKey:
		current.SecretRef = ""
	case current.SecretRef != "" && previous.Base != current.Base:
		return View{}, problem("key_required", "服务地址已更改，请为新地址输入密钥或清除旧密钥。")
	}
	next := s.data
	next.Providers = append([]savedProvider{}, s.data.Providers...)
	if index < 0 {
		next.Providers = append(next.Providers, current)
	} else {
		next.Providers[index] = current
	}
	if err := s.save(next); err != nil {
		if current.SecretRef != "" && current.SecretRef != previous.SecretRef {
			_ = s.secrets.remove(current.SecretRef)
		}
		return View{}, err
	}
	if previous.SecretRef != "" && previous.SecretRef != current.SecretRef {
		_ = s.secrets.remove(previous.SecretRef)
	}
	return s.view(), nil
}

func (s *Store) RemoveProvider(id string) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	item, index := s.provider(id)
	if index < 0 {
		return View{}, problem("not_found", "未找到提供商。")
	}
	next := s.data
	next.Providers = append(append([]savedProvider{}, next.Providers[:index]...), next.Providers[index+1:]...)
	if err := s.save(next); err != nil {
		return View{}, err
	}
	if item.SecretRef != "" {
		_ = s.secrets.remove(item.SecretRef)
	}
	return s.view(), nil
}

func (s *Store) SetSearch(value Search) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if value.Provider != "bing" && value.Provider != "brave" {
		return View{}, problem("invalid_params", "搜索提供商应为 Bing 或 Brave。")
	}
	if value.Enabled {
		if _, err := s.searchClient(value); err != nil {
			return View{}, problem("search_config_error", "无法启用此搜索提供商，请检查搜索配置。")
		}
	}
	next := s.data
	next.Search = &value
	if err := s.save(next); err != nil {
		return View{}, err
	}
	return s.view(), nil
}

func (s *Store) provider(id string) (savedProvider, int) {
	for i, item := range s.data.Providers {
		if item.ID == id {
			return item, i
		}
	}
	return savedProvider{}, -1
}

func (s *Store) save(value saved) error {
	raw, err := json.Marshal(value)
	if err == nil {
		err = s.db.Save(storage.Entry{Kind: "config", Key: "settings", Value: raw})
	}
	if err != nil {
		return problem("storage_error", "设置写入失败。")
	}
	s.data = value
	return nil
}

func (s *Store) Models() []task.Model {
	s.mu.RLock()
	defer s.mu.RUnlock()
	models := []task.Model{}
	for _, provider := range s.data.Providers {
		for _, m := range provider.Models {
			models = append(models, task.Model{
				ID:                provider.ID + ":" + m.ID,
				Name:              m.Name,
				SupportsImage:     m.SupportsImage,
				SupportsReasoning: m.SupportsReasoning,
				ReasoningEffort:   m.ReasoningEffort,
				ReasoningLevels:   append([]string(nil), m.ReasoningLevels...),
				ContextWindow:     m.ContextWindow,
				MaxOutputTokens:   m.MaxOutputTokens,
			})
		}
	}
	if s.env.ID != "" {
		models = append(models, task.Model{ID: s.env.ID, Name: s.env.Name, SupportsImage: s.env.SupportsImage})
	}
	return models
}

func (s *Store) ModelClient(id string) (*model.Client, Model, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, provider := range s.data.Providers {
		for _, selected := range provider.Models {
			if id == provider.ID+":"+selected.ID {
				key, err := s.secret(provider.SecretRef)
				if err != nil {
					return nil, Model{}, err
				}
				client, err := model.New(provider.Base, key)
				return client, selected, err
			}
		}
	}
	if s.env.ID != "" && id == s.env.ID {
		client, err := model.New(s.envBase, s.envKey)
		return client, s.env, err
	}
	return nil, Model{}, problem("model_not_configured", "请先配置模型。")
}

func (s *Store) Probe(ctx context.Context, input ProbeInput) ([]string, error) {
	if strings.TrimSpace(input.Base) == "" && input.ID != "" {
		s.mu.RLock()
		provider, index := s.provider(input.ID)
		s.mu.RUnlock()
		if index < 0 {
			return nil, problem("not_found", "未找到提供商。")
		}
		input.Base = provider.Base
	}
	base, err := model.NormalizeBase(input.Base)
	if err != nil || !validKey(input.APIKey) {
		return nil, problem("invalid_params", "服务地址或密钥格式无效。")
	}
	key := input.APIKey
	if key == "" && input.ID != "" {
		s.mu.RLock()
		provider, _ := s.provider(input.ID)
		if provider.SecretRef != "" && provider.Base != base {
			s.mu.RUnlock()
			return nil, problem("key_required", "测试新地址时请提供密钥。")
		}
		key, err = s.secret(provider.SecretRef)
		s.mu.RUnlock()
		if err != nil {
			return nil, err
		}
	}
	client, err := model.New(base, key)
	if err != nil {
		return nil, problem("invalid_params", "服务地址无效。")
	}
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	ids, err := client.ListModels(ctx)
	if err != nil {
		return nil, problem("provider_error", err.Error())
	}
	return ids, nil
}

func (s *Store) secret(ref string) (string, error) {
	if ref == "" {
		return "", nil
	}
	key := s.secrets.keys[ref]
	if key == "" {
		return "", problem("key_required", "此提供商还没有可用的本地密钥，请在设置中输入并保存 API Key。")
	}
	return key, nil
}

func (s *Store) SearchClient() (*search.Client, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.searchClient(s.searchSettings())
}

func (s *Store) searchClient(value Search) (*search.Client, error) {
	if !value.Enabled {
		return nil, nil
	}
	endpoint := s.searchURL
	if endpoint == "" {
		endpoint = "https://www.bing.com/search"
		if value.Provider == "brave" {
			endpoint = "https://api.search.brave.com/res/v1/web/search"
		}
	}
	return search.New(value.Provider, endpoint, s.searchKey)
}

func validateProvider(p *Provider) (string, error) {
	if len(p.ID) == 0 || len(p.ID) > 64 || strings.IndexFunc(p.ID, func(c rune) bool {
		return !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '-' || c == '_')
	}) >= 0 || strings.TrimSpace(p.Name) == "" || len(p.Name) > 120 || len(p.Models) > 100 {
		return "", problem("invalid_params", "提供商名称、标识或模型数量无效。")
	}
	base, err := model.NormalizeBase(p.Base)
	if err != nil {
		return "", problem("invalid_params", "请输入有效的模型服务地址。")
	}
	seen := make(map[string]bool)
	for i, m := range p.Models {
		if strings.TrimSpace(m.ID) != m.ID || m.ID == "" || len(m.ID) > 200 || strings.ContainsAny(m.ID, "\r\n\x00") ||
			seen[m.ID] || len(m.Name) > 120 || m.ContextWindow < 0 || m.ContextWindow > 10_000_000 ||
			m.MaxOutputTokens < 0 || m.MaxOutputTokens > 10_000_000 {
			return "", problem("invalid_params", "自定义模型含重复或无效字段。")
		}
		switch m.ReasoningEffort {
		case "", "none", "minimal", "low", "medium", "high", "xhigh":
		default:
			return "", problem("invalid_params", "推理等级无效。")
		}
		if len(m.ReasoningLevels) > 0 {
			levelSeen := make(map[string]bool, len(m.ReasoningLevels))
			cleaned := make([]string, 0, len(m.ReasoningLevels))
			for _, lv := range m.ReasoningLevels {
				switch lv {
				case "none", "minimal", "low", "medium", "high", "xhigh":
				default:
					return "", problem("invalid_params", "支持的思考强度无效。")
				}
				if !levelSeen[lv] {
					levelSeen[lv] = true
					cleaned = append(cleaned, lv)
				}
			}
			p.Models[i].ReasoningLevels = cleaned
		}
		if m.Name == "" {
			p.Models[i].Name = m.ID
		}
		seen[m.ID] = true
	}
	return base, nil
}

func validKey(key string) bool {
	return len(key) <= 4096 && strings.TrimSpace(key) == key && !strings.ContainsAny(key, "\r\n\x00")
}

func problem(code, message string) *task.Error { return &task.Error{Code: code, Message: message} }
