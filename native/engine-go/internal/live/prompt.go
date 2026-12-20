// prompt.go 组装发往模型的系统提示词，融合工程准则、项目 Bot 列表、工作区规则、场景技能与 Git 摘要。
package live

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/task"
)

// buildSystemPrompt 兼容旧调用方：不注入灵魂与长期记忆时走同一组装逻辑。
func buildSystemPrompt(ctx context.Context, input task.RunInput, supportsImage bool) string {
	return buildSystemPromptFull(ctx, input, supportsImage, "", "", computerAccess{})
}

// buildSystemPromptFull 组装系统提示词：灵魂在最前，长期记忆随后，工程准则与环境信息在后。
func buildSystemPromptFull(ctx context.Context, input task.RunInput, supportsImage bool, soul, memories string, access computerAccess) string {
	var b strings.Builder
	if soul != "" {
		b.WriteString(soul)
		b.WriteString("\n\n---\n")
	}
	if roleMD := strings.TrimSpace(input.RoleMD); roleMD != "" {
		b.WriteString("## Bot 角色定义（ROLE.md）\n")
		b.WriteString(roleMD)
		b.WriteString("\n\n---\n")
	}
	if input.DisableTools {
		b.WriteString(`你运行在用户本机。用简洁中文沟通，保留代码与标识符原样。
- 当前是群聊纯讨论场景，只做文字交流，不需要也无法读写文件、执行命令或调用工具；请直接回答用户或参与群讨论。
- 群聊发言像聊天，不像写报告：默认 2–4 句直接亮观点和依据，不写标题层级、开场白和结尾总结；只有用户明确要求详细分析时才展开。不要重复别人或前几轮已经说过的内容。
`)
	} else {
		b.WriteString(`你运行在用户本机。用简洁中文沟通，保留代码与标识符原样。

## 回复要精炼
- 先给结论或结果，再给必要证据；一句话能说清就只说一句。
- 不写开场白、客套和复述；工具调用之间不加过程旁白。
- 不重复贴代码全文或工具输出；引用位置写「文件:行号」。

## 工程任务
- 先读相关代码、测试与约定再动手；用户明确要求跳过的检查就跳过。
- 用 grep_search、read_file 等工具核实；改完按 projectChecks 做相关验证，汇报改动、验证结果与风险。
`)
	}

	if input.BotName != "" {
		if input.DisableTools {
			fmt.Fprintf(&b, "\n当前是群聊成员 Bot「%s」，参与文字讨论。\n", input.BotName)
		} else {
			fmt.Fprintf(&b, "\n当前 Bot：「%s」。\n", input.BotName)
		}
	}
	if input.OnStartWork != nil && !input.PlanOnly {
		b.WriteString("\n派发项目工作会话用 `start_work`（传入 projectPath、title、prompt）。\n")
	}
	if input.OnHandoffToBot != nil && !input.PlanOnly {
		b.WriteString("\n交接给其他 Bot 用 `handoff_to_bot`（传入 target、prompt）。\n")
	}
	if input.SSHTool != nil {
		b.WriteString("\nSSH 工具使用前先用 `ssh_list_servers` 确认服务器与授权级别；生产或高危操作需人工审批。\n")
	}
	if input.OnReportStep != nil {
		b.WriteString("\n工作流步骤完成后必须调用 `report_step` 提交 outcome 与 note（要求文档时填 documentRef）；不要操作其他步骤。\n")
	}
	if len(input.ProjectBots) > 0 && input.DelegateBot != nil && !input.DisableTools {
		b.WriteString("\n## 可协作 Bot\n仅当用户明确要求其他 Bot 参与或协助时才调用 delegate_bot；用户拒绝后不得重试。可选：")
		for i, bot := range input.ProjectBots {
			if i > 0 {
				b.WriteString("；")
			}
			fmt.Fprintf(&b, "%s（ID:%s，%s）", bot.Name, bot.ChatID, bot.ModelName)
		}
		b.WriteString("\n")
	}
	if supportsImage && !input.DisableTools {
		b.WriteString("需要查看图片时用 read_image。\n")
	}
	if input.Project != nil && !input.DisableTools {
		if rules := readWorkspaceRules(input.Project.Path); rules != "" {
			b.WriteString("\n## 项目协作约定（自动读取自工作区规则文件）\n")
			b.WriteString(rules)
			b.WriteString("\n")
		}
	}
	if memories != "" {
		b.WriteString("\n## 相关长期记忆（与最新说法冲突时以最新说法为准）\n")
		b.WriteString(memories)
		b.WriteString("\n")
	}
	if !input.DisableTools && access.known {
		switch {
		case !access.readOnly && !access.action && !access.browser:
			b.WriteString("\n## 电脑操控\n当前未开启电脑操控能力。若用户要求打开应用、操作电脑或控制浏览器，请直接说明可在行舟「设置 → 智能体 → 电脑操控」开启对应开关后重试，不要假装已经完成操作。\n")
		case !access.action && !access.browser:
			b.WriteString("\n当前仅开启只读桌面巡检（desktop_inspect / desktop_screenshot）；需要点击、输入或浏览器操控时请说明可在设置中开启，不要声称已操作。\n")
		default:
			b.WriteString("\n## 电脑操控\n- 多步桌面应用或网页操作（搜索、填写、设置、连续点击等）优先调用 `computer_use`，由内置电脑操控子 Agent 自动观察—操作—验证并只回传结果摘要，避免主上下文堆积大量截图。\n")
			b.WriteString("- 单步精准动作可直接使用 `desktop_inspect` / `desktop_action` / `browser_control`；网页任务优先 `browser_control`（snapshot/click/fill），桌面任务先 `desktop_inspect` 再用 `elementId` 操作并逐步验证。\n")
			b.WriteString("- 用户可在右下角实时预览看到操作画面并随时停止；遇到支付、删除、发送正式消息等高风险步骤应停下先请用户确认。\n")
		}
	}
	if !input.DisableTools {
		if playbooks := buildAdaptiveSkillPlaybooks(latestUserRequest(input.Turns), supportsImage, access); playbooks != "" {
			b.WriteString(playbooks)
		}
	}

	if input.PlanOnly {
		if input.TeamRole != "" {
			b.WriteString("\n## 当前模式：协作只读\n按用户指令调查或复核，给出可定位的代码证据和待验证项。\n")
		} else {
			b.WriteString("\n## 当前模式：计划模式（只读）\n仅分析代码、阅读文件并输出清晰方案，不修改任何文件，也不执行本地命令。\n")
		}
	}

	b.WriteString("\n## 当前本机与工作区环境\n")
	fmt.Fprintf(&b, "- 操作系统：%s/%s，当前日期：%s\n", runtime.GOOS, runtime.GOARCH, time.Now().Format("2006-01-02"))
	if input.Project != nil && !input.DisableTools {
		fmt.Fprintf(&b, "- 当前工作目录：`%s`（相对路径与命令默认基于此目录；未指定其他位置时，新文件和产物直接保存到此目录）\n", input.Project.Path)
		if input.WorkspacePath != "" {
			b.WriteString("- 说明：这是行舟为当前无项目聊天自动准备的本地工作区。\n")
		}
		if entries, err := listProjectDir(input.Project, input.Project.Path); err == nil && len(entries) > 0 {
			limit := min(len(entries), 30)
			names := make([]string, 0, limit)
			for _, e := range entries[:limit] {
				if e.Name == ".git" || e.Name == "node_modules" || e.Name == ".DS_Store" {
					continue
				}
				if e.Kind == "directory" {
					names = append(names, e.Name+"/")
				} else {
					names = append(names, e.Name)
				}
			}
			if len(names) > 0 {
				suffix := ""
				if len(entries) > limit {
					suffix = fmt.Sprintf(" …共 %d 项", len(entries))
				}
				fmt.Fprintf(&b, "- 工作区顶层内容：%s%s\n", strings.Join(names, ", "), suffix)
			}
		}
		if gitSummary := probeGitSummary(ctx, input.Project.Path); gitSummary != "" {
			fmt.Fprintf(&b, "- Git 状态：%s\n", gitSummary)
		}

	}

	return b.String()
}

// probeGitSummary 在 400ms 超时内快速探测工作区 Git 分支名与未提交改动数量。
func probeGitSummary(ctx context.Context, dir string) string {
	if _, err := os.Stat(filepath.Join(dir, ".git")); err != nil {
		return ""
	}
	probeCtx, cancel := context.WithTimeout(ctx, 400*time.Millisecond)
	defer cancel()
	cmd := exec.CommandContext(probeCtx, "git", "status", "--short", "--branch")
	cmd.Dir = dir
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) == 0 || lines[0] == "" {
		return ""
	}
	branch := strings.TrimPrefix(lines[0], "## ")
	dirty := len(lines) - 1
	if dirty == 0 {
		return fmt.Sprintf("分支 %s（工作区干净）", branch)
	}
	return fmt.Sprintf("分支 %s（%d 项未提交改动）", branch, dirty)
}

// readWorkspaceRules 向上最多查找 3 层仓库根目录，按“根 -> 子目录”顺序读取并截断 AGENTS.md / CLAUDE.md。
func readWorkspaceRules(dir string) string {
	// 若当前绑定目录是仓库子目录，向上最多查找 3 层仓库根规则并按「根 -> 子目录」层级合并。
	dirs := []string{filepath.Clean(dir)}
	cur := filepath.Clean(dir)
	for depth := 0; depth < 3; depth++ {
		if _, err := os.Stat(filepath.Join(cur, ".git")); err == nil {
			break
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
		if _, err := os.Stat(filepath.Join(cur, ".git")); err == nil {
			dirs = append([]string{cur}, dirs...)
			break
		}
	}

	candidates := []string{"AGENTS.md", "CLAUDE.md"}
	var sections []string
	for _, d := range dirs {
		for _, name := range candidates {
			full := filepath.Join(d, name)
			data, err := os.ReadFile(full)
			if err != nil || len(data) == 0 || !utf8.Valid(data) {
				continue
			}
			text := strings.TrimSpace(string(data))
			runes := []rune(text)
			if len(runes) > 3000 {
				text = string(runes[:3000]) + "\n…（规则文件较长，已截取前 3000 字，完整内容可用 read_file 查看）"
			}
			label := name
			if d != filepath.Clean(dir) {
				label = full
			}
			sections = append(sections, fmt.Sprintf("来源 `%s`：\n%s", label, text))
			break
		}
	}
	return strings.Join(sections, "\n\n")
}
