// Package settings 管理模型提供商、搜索服务、默认工作目录、本地 CLI 及定时任务等全局配置。
package settings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"xingzhou-agent/native/engine-go/internal/agentcli"
	"xingzhou-agent/native/engine-go/internal/agents"
	"xingzhou-agent/native/engine-go/internal/geminidock"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/search"
	"xingzhou-agent/native/engine-go/internal/storage"
	"xingzhou-agent/native/engine-go/internal/task"
)

// Model 描述单个提供商下配置的模型元数据与推理/接口能力开关。
type Model struct {
	ID                string   `json:"id"`
	Name              string   `json:"name"`
	SupportsImage     bool     `json:"supportsImage"`
	SupportsReasoning bool     `json:"supportsReasoning,omitempty"`
	ReasoningEffort   string   `json:"reasoningEffort,omitempty"`
	ReasoningLevels   []string `json:"reasoningLevels,omitempty"`
	ContextWindow     int      `json:"contextWindow,omitempty"`
	MaxOutputTokens   int      `json:"maxOutputTokens,omitempty"`
	UseResponsesAPI   bool     `json:"useResponsesApi,omitempty"`
}

// Provider 描述一个 OpenAI 兼容模型提供商的基础地址与下属模型列表。
type Provider struct {
	ID     string  `json:"id"`
	Name   string  `json:"name"`
	Base   string  `json:"baseUrl"`
	Models []Model `json:"models"`
}

// ProviderView 是面向前端脱敏后的提供商视图，隐藏真实 API Key 明文。
type ProviderView struct {
	Provider
	HasAPIKey   bool `json:"hasApiKey"`
	NeedsAPIKey bool `json:"needsApiKey,omitempty"`
}

// ProviderInput 是保存或更新模型提供商时的请求载荷，支持更新或显式清除密钥。
type ProviderInput struct {
	Provider
	APIKey   string `json:"apiKey"`
	ClearKey bool   `json:"clearApiKey"`
}

// ProbeInput 是探测提供商可用模型列表时的连接参数。
type ProbeInput struct {
	ID     string `json:"id"`
	Base   string `json:"baseUrl"`
	APIKey string `json:"apiKey"`
}

// Search 描述联网搜索功能的开关与服务商选择（bing 或 brave）。
type Search struct {
	Enabled  bool   `json:"enabled"`
	Provider string `json:"provider"`
}

// View 汇总前端设置页所需的脱敏提供商、搜索配置与工作区路径视图。
type View struct {
	Providers         []ProviderView `json:"providers"`
	Search            Search         `json:"search"`
	CredentialStorage string         `json:"credentialStorage"`
	EnvironmentModel  bool           `json:"environmentModel"`
	WorkspaceRoot     string         `json:"workspaceRoot"`
}

type workspaceConfig struct {
	Root string `json:"root"`
}

const maxProviders = 20

// Store 线程安全地维护运行时全部全局设置，并负责向本地文件与 SQLite 持久化。
type Store struct {
	mu            sync.RWMutex
	db            *storage.DB
	providers     []savedProvider
	clis          []agentcli.Config
	search        *Search
	env           Model
	envBase       string
	envKey        string
	searchURL     string
	searchKey     string
	searchDefault Search
	workspaceRoot string
}

// New 初始化配置存储，依次读取环境变量默认值并加载磁盘中的模型、CLI 与工作区配置。
func New(db *storage.DB) (*Store, error) {
	s := &Store{db: db}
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
	if err := s.loadProfile(); err != nil {
		return nil, err
	}
	if err := s.loadCLI(); err != nil {
		return nil, err
	}
	if err := s.loadWorkspaceRoot(); err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) loadWorkspaceRoot() error {
	raw, err := s.db.Read("config", "workspace")
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	var saved workspaceConfig
	if json.Unmarshal(raw, &saved) != nil {
		return errors.New("无法读取默认保存位置设置")
	}
	root := strings.TrimSpace(saved.Root)
	if root == "" || !filepath.IsAbs(root) {
		return nil
	}
	s.workspaceRoot = filepath.Clean(root)
	return nil
}

// WorkspaceRoot 返回未选择项目的对话默认保存根目录；空字符串表示使用内置工作区。
func (s *Store) WorkspaceRoot() string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.workspaceRoot
}

// SetWorkspaceRoot 保存默认保存根目录；传入空字符串恢复内置工作区。
func (s *Store) SetWorkspaceRoot(raw string) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	root := strings.TrimSpace(raw)
	if root == "" {
		if err := s.db.Delete(storage.Key{Kind: "config", Key: "workspace"}); err != nil {
			return View{}, problem("storage_error", "无法保存默认保存位置。")
		}
		s.workspaceRoot = ""
		return s.view(), nil
	}
	if !filepath.IsAbs(root) || len(root) > 4096 || strings.ContainsRune(root, 0) {
		return View{}, problem("invalid_params", "请选择有效的文件夹。")
	}
	canonical, err := filepath.EvalSymlinks(filepath.Clean(root))
	if err != nil {
		return View{}, problem("invalid_params", "所选文件夹不存在或无法访问。")
	}
	info, err := os.Stat(canonical)
	if err != nil || !info.IsDir() {
		return View{}, problem("invalid_params", "所选路径不是文件夹。")
	}
	probe, err := os.CreateTemp(canonical, ".xingzhou-write-check-*")
	if err != nil {
		return View{}, problem("invalid_params", "所选文件夹不可写。")
	}
	probePath := probe.Name()
	_ = probe.Close()
	_ = os.Remove(probePath)
	entry, err := json.Marshal(workspaceConfig{Root: canonical})
	if err == nil {
		err = s.db.Save(storage.Entry{Kind: "config", Key: "workspace", Value: entry})
	}
	if err != nil {
		return View{}, problem("storage_error", "无法保存默认保存位置。")
	}
	s.workspaceRoot = canonical
	return s.view(), nil
}

func (s *Store) searchSettings() Search {
	if s.search != nil {
		return *s.search
	}
	return s.searchDefault
}

// Get 返回当前全部全局设置的脱敏只读视图。
func (s *Store) Get() View {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.view()
}

func (s *Store) view() View {
	val := View{Providers: make([]ProviderView, 0, len(s.providers)), Search: s.searchSettings(),
		CredentialStorage: "file", EnvironmentModel: s.env.ID != "", WorkspaceRoot: s.workspaceRoot}
	for _, provider := range s.providers {
		val.Providers = append(val.Providers, ProviderView{Provider: provider.Provider,
			HasAPIKey: provider.APIKey != "", NeedsAPIKey: provider.NeedsAPIKey})
	}
	return val
}

// SaveProvider 校验参数并保存提供商配置与 API Key，修改服务地址时强制要求重新确认密钥。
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
	if index < 0 && len(s.providers) >= maxProviders {
		return View{}, problem("capacity_exceeded", "最多保存 20 个提供商。")
	}
	input.Base = base
	current := savedProvider{Provider: input.Provider, APIKey: previous.APIKey, NeedsAPIKey: previous.NeedsAPIKey}
	switch {
	case input.APIKey != "":
		current.APIKey, current.NeedsAPIKey = input.APIKey, false
	case input.ClearKey:
		current.APIKey, current.NeedsAPIKey = "", false
	case (current.APIKey != "" || current.NeedsAPIKey) && previous.Base != current.Base:
		return View{}, problem("key_required", "服务地址已更改，请为新地址输入密钥或清除旧密钥。")
	}
	next := slices.Clone(s.providers)
	if index < 0 {
		next = append(next, current)
	} else {
		next[index] = current
	}
	if err := s.saveModels(next); err != nil {
		return View{}, err
	}
	return s.view(), nil
}

// RemoveProvider 按 ID 删除指定模型提供商并同步落盘 models.json。
func (s *Store) RemoveProvider(id string) (View, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, index := s.provider(id)
	if index < 0 {
		return View{}, problem("not_found", "未找到提供商。")
	}
	next := slices.Delete(slices.Clone(s.providers), index, index+1)
	if err := s.saveModels(next); err != nil {
		return View{}, err
	}
	return s.view(), nil
}

// SetSearch 校验并持久化联网搜索开关与服务商设置。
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
	if err := s.saveSearch(&value); err != nil {
		return View{}, err
	}
	return s.view(), nil
}

func (s *Store) provider(id string) (savedProvider, int) {
	for i, item := range s.providers {
		if item.ID == id {
			return item, i
		}
	}
	return savedProvider{}, -1
}

func (s *Store) saveSearch(value *Search) error {
	raw, err := json.Marshal(struct{ Search *Search }{Search: value})
	if err == nil {
		err = s.db.Save(storage.Entry{Kind: "config", Key: "settings", Value: raw})
	}
	if err != nil {
		return problem("storage_error", "设置写入失败。")
	}
	s.search = value
	return nil
}

// NativeModels 仅返回自研模型循环可用的提供商与环境变量模型（不含本地 CLI 与 Gemini.app）。
func (s *Store) NativeModels() []task.Model {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.nativeModelsLocked()
}

func (s *Store) nativeModelsLocked() []task.Model {
	models := []task.Model{}
	for _, provider := range s.providers {
		local := providerLocalBase(provider.Base)
		for _, m := range provider.Models {
			models = append(models, task.Model{
				ID:                provider.ID + ":" + m.ID,
				Name:              m.Name,
				Provider:          provider.Name,
				Local:             local,
				SupportsImage:     m.SupportsImage,
				SupportsReasoning: m.SupportsReasoning,
				ReasoningEffort:   m.ReasoningEffort,
				ReasoningLevels:   append([]string(nil), m.ReasoningLevels...),
				ContextWindow:     m.ContextWindow,
				MaxOutputTokens:   m.MaxOutputTokens,
				UseResponsesAPI:   m.UseResponsesAPI,
			})
		}
	}
	if s.env.ID != "" {
		models = append(models, task.Model{ID: s.env.ID, Name: s.env.Name, Local: providerLocalBase(s.envBase), SupportsImage: s.env.SupportsImage})
	}
	return models
}

// providerLocalBase 判断提供商地址是否指向本机（localhost 或回环地址），用于在模型列表中标注本地模型。
func providerLocalBase(base string) bool {
	u, err := url.Parse(strings.TrimSpace(base))
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	if host == "localhost" || host == "0.0.0.0" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// Models 合并已配置提供商、环境变量模型与本地 CLI 模型，返回统一可选模型列表。
func (s *Store) Models() []task.Model {
	s.mu.RLock()
	defer s.mu.RUnlock()
	models := s.nativeModelsLocked()
	if geminidock.Available() {
		models = append(models, task.Model{ID: geminidock.ModelID, Name: geminidock.ModelName, GeminiDock: true})
	}
	return append(models, cliModels(s.clis)...)
}

func toAgentModels(items []task.Model) []agents.Model {
	out := make([]agents.Model, 0, len(items))
	for _, m := range items {
		out = append(out, agents.Model{
			ID: m.ID, Name: m.Name, SupportsImage: m.SupportsImage,
			SupportsReasoning: m.SupportsReasoning, ReasoningEffort: m.ReasoningEffort,
			ReasoningLevels: append([]string(nil), m.ReasoningLevels...),
			ContextWindow:   m.ContextWindow, MaxOutputTokens: m.MaxOutputTokens,
			UseResponsesAPI: m.UseResponsesAPI, CLIEngineID: m.CLIEngineID,
			CLICanReview: m.CLICanReview, GeminiDock: m.GeminiDock,
		})
	}
	return out
}

// Agents 返回统一的 Agent 目录：native 自研循环、Gemini.app 独立 Agent 与每个已保存的本地 CLI 引擎各自一项。
func (s *Store) Agents() []agents.Descriptor {
	s.mu.RLock()
	defer s.mu.RUnlock()
	native := s.nativeModelsLocked()
	out := []agents.Descriptor{{
		ID: agents.NativeID, Kind: agents.NativeID, Name: "行舟内置",
		Available: len(native) > 0, Models: toAgentModels(native),
		Capabilities: agents.Capabilities{
			Persistent: true, Resume: true, PlanOnly: true, Approvals: true,
			Images: true, ToolEvents: true, Usage: true, Steering: true,
		},
	}}
	if geminidock.Available() {
		out = append(out, agents.Descriptor{
			ID: agents.GeminiID, Kind: agents.GeminiID, Name: geminidock.ModelName, Available: true,
			Models: []agents.Model{{ID: geminidock.ModelID, Name: geminidock.ModelName, GeminiDock: true}},
			// Gemini.app 通过界面自动化界面任务执行，不提供可恢复线程、逐项审批与结构化工具事件。
			Capabilities: agents.Capabilities{},
		})
	}
	for _, cfg := range s.clis {
		kind := cfg.Kind
		out = append(out, agents.Descriptor{
			ID: agents.CLIPrefix + cfg.ID, Kind: kind, Name: cfg.Name,
			Available: strings.TrimSpace(cfg.Executable) != "",
			Models:    toAgentModels(cliModels([]agentcli.Config{cfg})),
			Capabilities: agents.Capabilities{
				Persistent: true,
				// 仅 Codex 明确可按线程 ID 恢复；ACP 会尝试 session/load 但取决于服务端，前端不承诺可恢复。
				Resume:     kind == "codex",
				PlanOnly:   cfg.SupportsReview(),
				Approvals:  kind == "codex" || kind == "acp",
				ToolEvents: true,
				Steering:   true,
			},
		})
	}
	return out
}

// ModelClient 按统一模型 ID 查找对应提供商或环境变量配置，构造可直接请求的模型客户端。
func (s *Store) ModelClient(id string) (*model.Client, Model, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, provider := range s.providers {
		for _, selected := range provider.Models {
			if id == provider.ID+":"+selected.ID {
				key, err := provider.key()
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

// Probe 在 8 秒超时内连接指定提供商地址拉取远端模型列表，支持复用已保存密钥（地址不变时）。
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
		if (provider.APIKey != "" || provider.NeedsAPIKey) && provider.Base != base {
			s.mu.RUnlock()
			return nil, problem("key_required", "测试新地址时请提供密钥。")
		}
		key, err = provider.key()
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

func (p savedProvider) key() (string, error) {
	if p.NeedsAPIKey {
		return "", problem("key_required", "此提供商还没有可用的本地密钥，请在设置中输入并保存 API Key。")
	}
	return p.APIKey, nil
}

// SearchClient 按当前搜索配置构造可用的网页搜索客户端，禁用时返回 nil。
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

// validateProvider 校验提供商 ID、地址及各模型字段合法性，并规整推理等级与默认展示名。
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
		if !task.ValidReasoningEffort(m.ReasoningEffort) {
			return "", problem("invalid_params", "推理等级无效。")
		}
		if len(m.ReasoningLevels) > 0 {
			levelSeen := make(map[string]bool, len(m.ReasoningLevels))
			cleaned := make([]string, 0, len(m.ReasoningLevels))
			for _, lv := range m.ReasoningLevels {
				if lv == "" || !task.ValidReasoningEffort(lv) {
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
