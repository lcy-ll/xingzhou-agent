// planner.go 工作流自动规划：把自然语言目标交给模型生成合法的工作流 YAML，并在校验失败时自动修复一次。
package workflows

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"gopkg.in/yaml.v3"

	"xingzhou-agent/native/engine-go/internal/model"
)

// PlanOptions 描述一次工作流规划请求的输入与开关。
type PlanOptions struct {
	Description   string
	AllowParallel bool
	AutoReview    bool
}

// PlanResult 是工作流规划的产出，YAML 已通过静态校验并规整为可直接保存的定义。
type PlanResult struct {
	Name       string     `json:"name"`
	YAML       string     `json:"yaml"`
	Definition Definition `json:"definition"`
}

// PlannerCall 发出一次模型对话请求并返回纯文本回复；由调用方绑定具体模型与超时。
type PlannerCall func(ctx context.Context, messages []model.Message) (string, error)

// ErrPlanEmpty 表示用户没有提供规划描述。
var ErrPlanEmpty = errors.New("请描述你想要的工作流目标或步骤")

const planMaxAttempts = 2

// planSystemPrompt 约束模型只输出符合本引擎 schema 的 YAML，避免未知字段和悬空引用。
const planSystemPrompt = `你是工作流设计助手。请根据用户的目标与约束，生成一份可直接执行的工作流 YAML，只输出 YAML 本体，不要 Markdown 代码块或解释。

YAML 结构（字段名必须完全一致，不要增加未知字段）：
name: 工作流名称
description: 一句话说明
limits:
  sendBack: 3
  maxRounds: 200
  maxDurationMinutes: 480
  maxParallel: 1
steps:
  - id: step_id
    name: 步骤名称
    mode: auto | input | collab | review
    handIn: note | outcome | document
    prompt: |
      给执行该步骤的 Agent 的明确指令。
    role: 可选角色说明
    reviewOf: 可选，被审查的步骤 id
    outcomes:
      - name: 结果名称
        to: 下一个步骤 id 或 end
        limit: 可选数字

规则：
- id 只能使用字母、数字、下划线；至少有 1 个步骤；每个步骤至少有 1 个 outcome。
- outcomes.to 必须是已存在的步骤 id、end，或这些的列表（列表表示并行分支）。
- mode=auto 由 Agent 自动执行；mode=input/review 暂停等待用户输入或审查，不拉起 Agent。
- 需要返工打回时，把 outcome 指回前序步骤。
- 所有步骤必须可达，避免悬空分支；最终必须能通过某个 outcome 到达 end。
- 步骤 prompt 用简洁中文写清要做什么、交付什么。`

// BuildPlanMessages 构造工作流规划请求消息，选项会影响对并行与自动审查的约束。
func BuildPlanMessages(opts PlanOptions) []model.Message {
	var extra strings.Builder
	if opts.AllowParallel {
		extra.WriteString("\n- 本次允许并行：可以为同一步骤配置多个 to 目标形成并行分支，maxParallel 按需设置（不超过 3），仅在任务确实可拆分时使用。")
	} else {
		extra.WriteString("\n- 本次不允许并行：所有 outcome 的 to 只能指向单个步骤或 end，maxParallel 固定为 1，不要设计并行分支。")
	}
	if opts.AutoReview {
		extra.WriteString("\n- 本次开启自动审查：在最终到达 end 之前加入一个 mode=auto 的自动审查步骤（名称包含「自动审查」，reviewOf 指向主要实现步骤），审查不通过时打回对应实现步骤，通过才到 end。")
	} else {
		extra.WriteString("\n- 本次不要求自动审查；除非步骤本身需要人工审查，否则不要额外添加审查步骤。")
	}
	system := planSystemPrompt + extra.String()
	return []model.Message{
		{Role: "system", Content: system},
		{Role: "user", Content: strings.TrimSpace(opts.Description)},
	}
}

// parsePlanReply 从模型回复中提取 YAML 文本，去掉常见 Markdown 代码块包裹。
func parsePlanReply(raw string) string {
	text := strings.TrimSpace(raw)
	if strings.HasPrefix(text, "```") {
		text = strings.TrimPrefix(text, "```yaml")
		text = strings.TrimPrefix(text, "```YAML")
		text = strings.TrimPrefix(text, "```")
		if idx := strings.LastIndex(text, "```"); idx >= 0 {
			text = text[:idx]
		}
	}
	return strings.TrimSpace(text)
}

// ensureAutoReview 在开启自动审查却缺少审查步骤时补一个标准自动审查步骤，并把原本指向 end 的自动步骤改为先进入审查。
func ensureAutoReview(def *Definition) {
	hasReview := false
	for _, st := range def.Steps {
		if st.Mode == ModeReview {
			hasReview = true
			break
		}
		if st.Mode == ModeAuto && (strings.Contains(st.Name, "审查") || strings.Contains(strings.ToLower(st.ID), "review")) {
			hasReview = true
			break
		}
	}
	if hasReview {
		return
	}
	reviewID := "auto_review"
	for i := 2; def.StepByID(reviewID) != nil; i++ {
		reviewID = fmt.Sprintf("auto_review_%d", i)
	}
	firstImplement := ""
	for i := range def.Steps {
		if def.Steps[i].Mode != ModeAuto {
			continue
		}
		if firstImplement == "" {
			firstImplement = def.Steps[i].ID
		}
		for j := range def.Steps[i].Outcomes {
			oc := &def.Steps[i].Outcomes[j]
			for k, to := range oc.To {
				if to == EndTarget {
					oc.To[k] = reviewID
				}
			}
		}
	}
	if firstImplement == "" {
		firstImplement = def.Steps[0].ID
	}
	def.Steps = append(def.Steps, Step{
		ID:       reviewID,
		Name:     "自动审查",
		Mode:     ModeAuto,
		HandIn:   HandInNote,
		ReviewOf: firstImplement,
		Prompt:   "审查前面步骤的产出是否满足任务目标与质量要求；不满足时从 outcome 打回对应实现步骤，满足则通过。",
		Outcomes: []Outcome{
			{Name: "通过", To: Targets{EndTarget}},
			{Name: "打回", To: Targets{firstImplement}, Limit: def.Limits.SendBack},
		},
	})
}

// Plan 调用模型生成工作流，校验失败时把错误反馈给模型尝试修复；返回已规整的 YAML 与定义。
func Plan(ctx context.Context, call PlannerCall, opts PlanOptions) (PlanResult, error) {
	opts.Description = strings.TrimSpace(opts.Description)
	if opts.Description == "" {
		return PlanResult{}, ErrPlanEmpty
	}
	messages := BuildPlanMessages(opts)
	var lastErr error
	for attempt := 1; attempt <= planMaxAttempts; attempt++ {
		raw, err := call(ctx, messages)
		if err != nil {
			return PlanResult{}, err
		}
		yamlText := parsePlanReply(raw)
		def, parseErr := ParseDefinition(yamlText)
		if parseErr == nil {
			if !opts.AllowParallel {
				def.Limits.MaxParallel = 1
			}
			if opts.AutoReview {
				ensureAutoReview(&def)
				if err := NormalizeDefinition(&def); err != nil {
					lastErr = err
					continue
				}
			}
			out, marshalErr := yaml.Marshal(&def)
			if marshalErr != nil {
				return PlanResult{}, fmt.Errorf("生成工作流 YAML 失败：%w", marshalErr)
			}
			canonical := string(out)
			if _, checkErr := ParseDefinition(canonical); checkErr != nil {
				return PlanResult{}, fmt.Errorf("生成的工作流无法通过校验：%w", checkErr)
			}
			return PlanResult{Name: def.Name, YAML: canonical, Definition: def}, nil
		}
		lastErr = parseErr
		if attempt == planMaxAttempts {
			break
		}
		messages = append(messages,
			model.Message{Role: "assistant", Content: raw},
			model.Message{Role: "user", Content: "上面的 YAML 未通过校验：" + parseErr.Error() + "。请修正后只输出完整 YAML，不要附加解释或代码围栏。"},
		)
	}
	return PlanResult{}, fmt.Errorf("模型生成的工作流未通过校验：%w", lastErr)
}
