package agentcli

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"xingzhou-agent/native/engine-go/internal/task"
	"xingzhou-agent/native/engine-go/internal/workspace"
)

type Config struct {
	ID         string   `json:"id"`
	Kind       string   `json:"kind"`
	Name       string   `json:"name"`
	Executable string   `json:"executable"`
	Args       []string `json:"args,omitempty"`
	Models     []Model  `json:"models"`
}

type Model struct {
	ID     string   `json:"id"`
	Name   string   `json:"name"`
	Effort []string `json:"reasoningLevels,omitempty"`
}

func (cfg Config) ModelID(id string) string { return "cli:" + cfg.ID + ":" + id }
func (cfg Config) SupportsReview() bool     { return cfg.Kind == "codex" }

func Detect(ctx context.Context) []Config {
	items := []Config{
		{Kind: "codex", Name: "Codex CLI", Executable: "codex"},
		{Kind: "pi", Name: "Pi CLI", Executable: "pi"},
		{Kind: "acp", Name: "OpenCode", Executable: "opencode", Args: []string{"acp"}},
	}
	home, _ := os.UserHomeDir()
	for i, cfg := range items {
		cmd := workspace.LocalTool(ctx, cfg.Executable)
		switch {
		case cmd.Err == nil:
			items[i].Executable = cmd.Path
		default:
			candidates := []string{filepath.Join(home, ".local", "bin", cfg.Executable)}
			if cfg.Kind == "codex" {
				candidates = append(candidates, "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex")
			}
			items[i].Executable = ""
			for _, path := range candidates {
				if !filepath.IsAbs(path) {
					continue
				}
				if info, err := os.Stat(path); err == nil && info.Mode().IsRegular() && info.Mode()&0111 != 0 {
					items[i].Executable = path
					break
				}
			}
		}
	}
	return items
}

func Probe(ctx context.Context, cfg Config, cwd string) (Config, error) {
	cfg.Name, cfg.Executable = strings.TrimSpace(cfg.Name), strings.TrimSpace(cfg.Executable)
	if cfg.ID == "" || len(cfg.ID) > 80 || strings.ContainsAny(cfg.ID, ":/\\\r\n") ||
		cfg.Name == "" || cfg.Executable == "" || len(cfg.Args) > 32 ||
		(!filepath.IsAbs(cfg.Executable) && strings.ContainsRune(cfg.Executable, filepath.Separator)) {
		return cfg, errors.New("请填写名称和可执行文件的绝对路径或命令名")
	}
	var models []Model
	var err error
	switch cfg.Kind {
	case "codex":
		models, err = codexModels(ctx, cfg, cwd)
	case "pi":
		models, err = piModels(ctx, cfg, cwd)
	case "acp":
		models, err = acpModels(ctx, cfg, cwd)
	default:
		return cfg, errors.New("请选择支持的 CLI 协议")
	}
	if err != nil {
		return cfg, err
	}
	cfg.Models = nil
	seen := map[string]bool{}
	for _, model := range models {
		if model.ID != "" && !seen[model.ID] {
			seen[model.ID] = true
			if model.Name == "" {
				model.Name = model.ID
			}
			cfg.Models = append(cfg.Models, model)
		}
	}
	if len(cfg.Models) == 0 {
		return cfg, errors.New("此 CLI 未返回可选模型，请检查所选路径、登录状态和模型配置")
	}
	return cfg, nil
}

func Run(ctx context.Context, cfg Config, selected Model, input task.RunInput, emit func(task.Update)) error {
	if input.PlanOnly && !cfg.SupportsReview() {
		return errors.New("此 CLI 未提供可验证的只读模式")
	}
	if !slices.Contains(selected.Effort, input.ReasoningEffort) {
		input.ReasoningEffort = ""
	}
	if len(input.Turns) > 0 && len(input.Turns[len(input.Turns)-1].Images) > 0 {
		return errors.New("此 CLI Bot 暂只接收文字与项目文件引用")
	}
	if cfg.Kind != "codex" && input.RequireApproval {
		allowed, err := input.Approve(ctx, task.ApprovalRequest{
			Tool: "local_cli", Action: "允许本地 CLI 执行本轮", Category: "command",
			Target: cfg.Executable, Detail: "本轮由 " + cfg.Name + " 管理文件和命令权限。",
		})
		if err != nil {
			return err
		}
		if !allowed {
			return errors.New("本轮本地 CLI 执行已被拒绝")
		}
	}
	switch cfg.Kind {
	case "codex":
		return runCodex(ctx, cfg, selected, input, emit)
	case "pi":
		return runPi(ctx, cfg, selected, input, emit)
	case "acp":
		return runACP(ctx, cfg, selected, input, emit)
	default:
		return errors.New("无法使用此 CLI 协议")
	}
}

func instruction(input task.RunInput) string {
	prompt := "在当前项目目录内完成用户指令。先定位相关代码，做局部改动，验证后报告真实结果。"
	if input.BotName != "" {
		prompt = "你是行舟项目的 Bot「" + input.BotName + "」。" + prompt
	}
	if input.PlanOnly {
		prompt += "本轮只读。阅读代码并报告发现，不得修改文件或运行可能写入的命令。"
	}
	start := max(0, len(input.Turns)-7)
	var history strings.Builder
	for i, turn := range input.Turns[start:] {
		if i == len(input.Turns[start:])-1 {
			return prompt + "\n" + history.String() + "\n当前指令：\n" + turn.Text
		}
		if turn.Text != "" {
			runes := []rune(turn.Text)
			history.WriteString("\n" + turn.Role + "：" + string(runes[:min(len(runes), 2000)]))
		}
	}
	return prompt
}

// CLI 在当前轮结束后接收待处理的追加指令。
func nextPrompt(input task.RunInput) string {
	if input.Steering == nil {
		return ""
	}
	return strings.Join(input.Steering(true), "\n")
}
