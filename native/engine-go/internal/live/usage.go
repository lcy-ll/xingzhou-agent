// usage.go 统计单次任务每轮模型请求的 token 用量、分类上下文估算与上下文浏览器明细。
package live

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
)

// usageTracker 累计单次任务跨多轮请求的 token 总量与统计来源（reported/estimated/mixed）。
type usageTracker struct {
	value    task.Usage
	reported int
}

// roundMeta 记录一次模型请求的耗时与上下文事件，由运行器在请求前后测量。
type roundMeta struct {
	DurationMS  int64
	WaitMS      int64
	ThinkMS     int64
	ReplyMS     int64
	Compactions int
	Prunes      int
}

// record 记录单轮模型请求的真实或估算用量、耗时及上下文分布快照，并实时推送任务更新。
func (u *usageTracker) record(messages []model.Message, tools []model.Tool, text string, calls []model.Call,
	reported *model.Usage, meta roundMeta, emit func(task.Update)) {
	prompt, output, total := 0, 0, 0
	u.value.Rounds++
	source := "estimated"
	if reported != nil {
		source = "reported"
		u.reported++
		prompt, output, total = reported.Prompt, reported.Completion, reported.Total
	} else {
		prompt = estimatePrompt(messages, tools)
		output = estimateText(text)
		for _, call := range calls {
			output += estimateText(call.Function.Name) + estimateText(call.Function.Arguments)
		}
	}
	if total == 0 {
		total = prompt + output
	}
	breakdown, groups := estimateContext(messages, tools)
	roundSource := "estimated"
	if reported != nil {
		roundSource = "reported"
	}
	u.value.InputTokens += prompt
	u.value.OutputTokens += output
	u.value.TotalTokens += total
	u.value.ContextTokens = prompt
	u.value.ContextSource = source
	u.value.Breakdown = &breakdown
	switch u.reported {
	case 0:
		u.value.Source = "estimated"
	case u.value.Rounds:
		u.value.Source = "reported"
	default:
		u.value.Source = "mixed"
	}
	snapshot := u.value
	step := &task.ContextStep{
		Round: u.value.Rounds, At: time.Now().UTC(), InputTokens: prompt, OutputTokens: output,
		ContextTokens: prompt, ContextWindow: u.value.ContextWindow, Source: roundSource, Breakdown: breakdown,
		Groups: groups, Replied: strings.TrimSpace(text) != "",
		DurationMS: meta.DurationMS, WaitMS: meta.WaitMS, ThinkMS: meta.ThinkMS, ReplyMS: meta.ReplyMS,
		Compactions: meta.Compactions, Prunes: meta.Prunes,
	}
	if reported != nil {
		step.CachedTokens = reported.CacheHit
		if reported.Details != nil && reported.Details.Cached != nil {
			step.CachedTokens = reported.Details.Cached
		}
	}
	emit(task.Update{Usage: &snapshot, ContextStep: step})
}

// 兼容接口省略用量时给出估算。图片使用独立占位估算，避免把 Base64 长度算进文本配额。
func estimatePrompt(messages []model.Message, tools []model.Tool) int {
	return estimateBreakdown(messages, tools).Sum()
}

// estimateBreakdown 按上下文类别拆分估算，和 estimatePrompt 使用同一套字符/字符数折算规则。
func estimateBreakdown(messages []model.Message, tools []model.Tool) task.ContextBreakdown {
	b, _ := estimateContext(messages, tools)
	return b
}

var contextCategoryOrder = []string{
	"system", "skills", "injected", "tools", "user", "assistant", "reasoning", "toolCalls", "toolResults", "images",
}

type contextCollector struct {
	breakdown task.ContextBreakdown
	items     map[string][]task.ContextItem
}

func (c *contextCollector) add(category, label string, tokens int, preview string) {
	if tokens <= 0 && preview == "" {
		return
	}
	c.items[category] = append(c.items[category], task.ContextItem{
		Label: clipRunes(label, 48), Tokens: tokens, Preview: clipPreview(preview, 60),
	})
}

func (c *contextCollector) tokenMap() map[string]int {
	b := c.breakdown
	return map[string]int{
		"system": b.System, "skills": b.Skills, "injected": b.Injected, "tools": b.Tools,
		"user": b.User, "assistant": b.Assistant, "reasoning": b.Reasoning,
		"toolCalls": b.ToolCalls, "toolResults": b.ToolResults, "images": b.Images,
	}
}

// estimateContext 同时返回分类估算与上下文浏览器的分组明细。
// 系统提示词按二级标题拆成基础规则（system）、专项规范（skills）与环境/项目约定/恢复记录（injected）。
func estimateContext(messages []model.Message, tools []model.Tool) (task.ContextBreakdown, []task.ContextGroup) {
	c := &contextCollector{items: map[string][]task.ContextItem{}}
	c.breakdown.System = 3
	for _, tool := range tools {
		params := 0
		if tool.Function.Parameters != nil {
			if raw, err := json.Marshal(tool.Function.Parameters); err == nil {
				params = estimateText(string(raw))
			}
		}
		tokens := 24 + estimateText(tool.Function.Name) + estimateText(tool.Function.Description) + params
		c.breakdown.Tools += tokens
		c.add("tools", tool.Function.Name, tokens, tool.Function.Description)
	}
	for index, msg := range messages {
		overhead := 4 + estimateText(msg.Role)
		textContent, textTokens, imageTokens, imageCount := messageContentStats(msg)
		reasoningTokens := estimateText(msg.ReasoningContent)
		c.breakdown.Reasoning += reasoningTokens
		if reasoningTokens > 0 {
			c.add("reasoning", fmt.Sprintf("思考 #%d", index+1), reasoningTokens, msg.ReasoningContent)
		}
		switch msg.Role {
		case "system":
			sections := splitPromptSections(textContent)
			for _, section := range sections {
				tokens := estimateText(section.title) + estimateText(section.body)
				if tokens == 0 {
					continue
				}
				switch {
				case strings.HasPrefix(section.title, "专项规范"):
					c.breakdown.Skills += tokens
					c.add("skills", section.title, tokens, section.body)
				case strings.HasPrefix(section.title, "项目协作约定"), strings.HasPrefix(section.title, "当前本机与工作区环境"):
					c.breakdown.Injected += tokens
					c.add("injected", section.title, tokens, section.body)
				default:
					c.breakdown.System += tokens
					label := section.title
					if label == "" {
						label = "基础设定"
					}
					c.add("system", label, tokens, section.body)
				}
			}
			c.breakdown.System += overhead
		case "user":
			c.breakdown.User += overhead + textTokens
			c.add("user", fmt.Sprintf("用户消息 #%d", index+1), textTokens, textContent)
			c.breakdown.Images += imageTokens
			for n := 0; n < imageCount; n++ {
				c.add("images", fmt.Sprintf("图片 #%d", n+1), 768, "")
			}
		case "assistant":
			if isInjectedSummary(textContent) {
				c.breakdown.Injected += overhead + textTokens
				c.add("injected", "早期工作记忆摘要", textTokens, textContent)
			} else {
				c.breakdown.Assistant += overhead + textTokens
				c.add("assistant", fmt.Sprintf("助手消息 #%d", index+1), textTokens, textContent)
			}
			c.breakdown.Images += imageTokens
		default:
			c.breakdown.ToolResults += overhead + textTokens
			c.add("toolResults", fmt.Sprintf("工具结果 #%d", index+1), textTokens, textContent)
			c.breakdown.Images += imageTokens
		}
		for _, call := range msg.Calls {
			tokens := estimateText(call.Function.Name) + estimateText(call.Function.Arguments)
			c.breakdown.ToolCalls += tokens
			c.add("toolCalls", call.Function.Name, tokens, call.Function.Arguments)
		}
	}
	return c.breakdown, buildContextGroups(c)
}

// buildContextGroups 按固定分类顺序汇总上下文浏览器条目，并限制总条目数以防快照过大。
func buildContextGroups(c *contextCollector) []task.ContextGroup {
	const maxGroupItems = 60
	const maxTotalItems = 90
	tokensByCategory := c.tokenMap()
	groups := make([]task.ContextGroup, 0, len(contextCategoryOrder))
	remaining := maxTotalItems
	for _, category := range contextCategoryOrder {
		items := c.items[category]
		total := tokensByCategory[category]
		if len(items) == 0 && total == 0 {
			continue
		}
		group := task.ContextGroup{Category: category, Count: len(items), Tokens: total}
		limit := min(len(items), maxGroupItems, max(0, remaining))
		shownTokens := 0
		for i := 0; i < limit; i++ {
			group.Items = append(group.Items, items[i])
			shownTokens += items[i].Tokens
		}
		remaining -= limit
		if limit < len(items) {
			group.Items = append(group.Items, task.ContextItem{
				Label: fmt.Sprintf("其余 %d 项", len(items)-limit), Tokens: max(0, total-shownTokens),
			})
		}
		groups = append(groups, group)
	}
	return groups
}

// messageContentStats 提取消息纯文本内容并分别估算文本 token 与多模态图片占位 token。
func messageContentStats(msg model.Message) (text string, textTokens, imageTokens, imageCount int) {
	switch content := msg.Content.(type) {
	case string:
		text = content
		textTokens = estimateText(content)
	case []model.Part:
		var parts []string
		for _, part := range content {
			if part.ImageURL != nil {
				imageTokens += 768
				imageCount++
			} else if part.Text != "" {
				parts = append(parts, part.Text)
				textTokens += estimateText(part.Text)
			}
		}
		text = strings.Join(parts, "\n")
	}
	return text, textTokens, imageTokens, imageCount
}

type promptSection struct {
	title string
	body  string
}

// splitPromptSections 按 Markdown 二级标题（## ）拆分系统提示词段落，便于归类统计。
func splitPromptSections(content string) []promptSection {
	lines := strings.Split(content, "\n")
	sections := make([]promptSection, 0, 4)
	current := promptSection{}
	for _, line := range lines {
		if strings.HasPrefix(line, "## ") {
			sections = append(sections, current)
			current = promptSection{title: strings.TrimSpace(strings.TrimPrefix(line, "## "))}
			continue
		}
		current.body += line + "\n"
	}
	sections = append(sections, current)
	return sections
}

func isInjectedSummary(text string) bool {
	trimmed := strings.TrimSpace(text)
	return strings.HasPrefix(trimmed, "此前工具执行记录") || strings.HasPrefix(trimmed, "[早期对话工作记忆摘要")
}

func clipPreview(text string, limit int) string {
	collapsed := strings.Join(strings.Fields(text), " ")
	runes := []rune(collapsed)
	if len(runes) <= limit {
		return collapsed
	}
	return string(runes[:limit]) + "…"
}

// estimateText 按“汉字 1 token、其他字符约 4 字符 1 token”快速估算文本 token 数。
func estimateText(value string) int {
	runes := utf8.RuneCountInString(value)
	han := 0
	for _, letter := range value {
		if unicode.Is(unicode.Han, letter) {
			han++
		}
	}
	return han + (runes-han+3)/4
}
