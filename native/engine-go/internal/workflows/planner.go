// planner.go 工作流自动规划：优先匹配已有工作流，否则让模型生成 format 2 YAML；校验失败时自动修复一次，并支持基于现有 YAML 微调。
package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"

	"xingzhou-agent/native/engine-go/internal/model"
)

// PlanWorkflowRef 描述一条可供匹配的已有工作流摘要。
type PlanWorkflowRef struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Summary string `json:"summary,omitempty"`
	YAML    string `json:"-"`
}

// PlanOptions 描述一次工作流规划请求的输入与开关。
type PlanOptions struct {
	Description       string
	AllowParallel     bool
	HumanDecision     bool
	Existing          []PlanWorkflowRef
	BaseYAML          string
	RefineInstruction string
}

// PlanResult 是工作流规划的产出，YAML 已通过静态校验并规整为可直接保存的定义。
type PlanResult struct {
	Name              string     `json:"name"`
	ShortName         string     `json:"shortName,omitempty"`
	Summary           string     `json:"summary,omitempty"`
	Decision          string     `json:"decision,omitempty"`
	MatchedWorkflowID string     `json:"matchedWorkflowId,omitempty"`
	YAML              string     `json:"yaml"`
	Definition        Definition `json:"definition"`
}

// PlannerCall 发出一次模型对话请求并返回纯文本回复；由调用方绑定具体模型与超时。
type PlannerCall func(ctx context.Context, messages []model.Message) (string, error)

// ErrPlanEmpty 表示用户既没有提供规划描述，也没有提供微调指令。
var ErrPlanEmpty = errors.New("请描述你想要的工作流目标或步骤")

const planMaxAttempts = 2

// planSystemPrompt 约束模型按 JSON 信封返回：匹配已有工作流或输出符合 format 2 的完整 YAML。
const planSystemPrompt = `你是工作流设计助手。请根据用户的目标与约束决定沿用已有工作流，或生成/微调一份可直接执行的工作流 YAML。

只输出一个 JSON 对象，不要代码围栏或解释：
- 沿用已有工作流：{"decision":"reuse","workflowId":"<已有工作流的 id>","summary":"为什么匹配它"}
- 生成或微调：{"decision":"new","summary":"一句话说明流程设计","yaml":"<完整 YAML 字符串>"}

生成的 YAML 使用 format 2（字段名必须完全一致，不要增加未知字段）：
format: 2
name: 工作流名称
short_name: 短名称
description: 一句话说明
when: 适用场景
limits:
  sendBack: 3
  maxRounds: 200
  maxDurationMinutes: 480
  maxParallel: 1
steps:
  - id: step_id
    name: 步骤名称
    mode: auto | input | collab | review
    prompt: |
      给执行该步骤的 Agent 的明确指令。
    output: document          # 可选，只表示该步需要交付文档
    input:                    # mode 为 input 时使用
      placeholder: 提示用户输入什么
      allow_attachments: false
      required: true
      choices: [可选项1, 可选项2]   # 可选
    options:
      review_of: step_id      # 可选，人工审阅或复核的步骤
      role: 可选角色说明
      model_hint: fast | balanced | strong  # 可选，模型选择提示
      tools: [git_status, read_file]        # 可选
      permission: workspace                 # 可选：read / workspace / auto_review / full
    outcomes:
      - name: 结果名称
        to: 下一个步骤 id 或 end
        limit: 可选数字

规则：
- id 只能使用字母、数字、下划线；至少有 1 个步骤；每个步骤至少有 1 个 outcome（或 next/branches）。
- outcomes.to 必须是已存在的步骤 id、end，或这些的列表（列表表示并行分支）。
- mode=auto 由 Agent 自动执行；mode=input/review 暂停等待用户输入或审阅，不拉起 Agent。
- 需要返工打回时，把 outcome 指回前序步骤，并设置合理的 limit。
- 所有步骤必须可达，避免悬空分支；最终必须能通过某个 outcome 到达 end。
- 步骤 prompt 用简洁中文写清要做什么、交付什么。`

// BuildPlanMessages 构造工作流规划请求消息；选项会影响对并行、由你拍板、模板匹配与微调的约束。
func BuildPlanMessages(opts PlanOptions) []model.Message {
	var system strings.Builder
	system.WriteString(planSystemPrompt)
	if opts.AllowParallel {
		system.WriteString("\n- 本次允许并行：可以为同一步骤配置多个 to 目标形成并行分支，maxParallel 按需设置（不超过 3），仅在任务确实可拆分时使用。")
	} else {
		system.WriteString("\n- 本次不允许并行：所有 outcome 的 to 只能指向单个步骤或 end，maxParallel 固定为 1，不要设计并行分支。")
	}
	if opts.HumanDecision {
		system.WriteString("\n- 本次开启「关键方案由你拍板」：在关键方案或最终执行前加入一个 mode=review 的人工决定步骤（名称「由你拍板」，options.review_of 指向关键方案步骤），同意才继续，不同意可打回修改。")
	} else {
		system.WriteString("\n- 本次不额外要求「由你拍板」步骤；除非流程本身需要人工审核，否则不要添加。")
	}
	if len(opts.Existing) > 0 {
		system.WriteString("\n\n## 可复用的已有工作流\n如果下列工作流与需求匹配，优先返回 reuse，不要重写：\n")
		for _, ref := range opts.Existing {
			fmt.Fprintf(&system, "- id: %s；名称：%s；说明：%s；步骤：%s\n", ref.ID, ref.Name, clipPlanText(ref.Summary, 160), stepsSummary(ref.YAML))
		}
	} else {
		system.WriteString("\n- 当前没有可复用的已有工作流，必须返回 decision=new。")
	}
	if strings.TrimSpace(opts.BaseYAML) != "" {
		system.WriteString("\n\n## 微调现有工作流\n请保留现有 YAML 中与修改意见无关的部分，按修改意见调整后返回 decision=new 与完整 YAML。\n现有 YAML：\n```yaml\n")
		system.WriteString(strings.TrimSpace(opts.BaseYAML))
		system.WriteString("\n```\n修改意见：")
		system.WriteString(strings.TrimSpace(opts.RefineInstruction))
	}
	userText := strings.TrimSpace(opts.Description)
	if userText == "" {
		userText = strings.TrimSpace(opts.RefineInstruction)
	}
	return []model.Message{
		{Role: "system", Content: system.String()},
		{Role: "user", Content: userText},
	}
}

// stepsSummary 从已有 YAML 中提取步骤名摘要，供匹配提示使用。
func stepsSummary(rawYAML string) string {
	def, err := ParseDefinition(rawYAML)
	if err != nil {
		return "（YAML 无法解析）"
	}
	parts := make([]string, 0, len(def.Steps))
	for i := range def.Steps {
		st := &def.Steps[i]
		parts = append(parts, fmt.Sprintf("%s(%s)", st.Name, st.Mode))
		if i >= 7 {
			parts = append(parts, "…")
			break
		}
	}
	return strings.Join(parts, " → ")
}

func clipPlanText(s string, maxRunes int) string {
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}

// parsePlanReply 去掉代码块围栏，返回去除首尾空白后的文本。
func parsePlanReply(raw string) string {
	text := strings.TrimSpace(raw)
	if strings.HasPrefix(text, "```") {
		text = strings.TrimPrefix(text, "```json")
		text = strings.TrimPrefix(text, "```JSON")
		text = strings.TrimPrefix(text, "```yaml")
		text = strings.TrimPrefix(text, "```YAML")
		text = strings.TrimPrefix(text, "```")
		if idx := strings.LastIndex(text, "```"); idx >= 0 {
			text = text[:idx]
		}
	}
	return strings.TrimSpace(text)
}

type planEnvelope struct {
	Decision   string `json:"decision"`
	WorkflowID string `json:"workflowId"`
	Summary    string `json:"summary"`
	YAML       string `json:"yaml"`
}

// decodePlanEnvelope 解析模型返回的 JSON 信封；不是 JSON 时把全文当作 YAML（兼容直接输出 YAML 的模型）。
func decodePlanEnvelope(raw string) (planEnvelope, error) {
	text := parsePlanReply(raw)
	if text == "" {
		return planEnvelope{}, errors.New("模型返回为空")
	}
	if strings.HasPrefix(text, "{") {
		var env planEnvelope
		if err := json.Unmarshal([]byte(text), &env); err == nil {
			return env, nil
		}
		if start := strings.Index(text, "{"); start >= 0 {
			if end := strings.LastIndex(text, "}"); end > start {
				var env planEnvelope
				if err := json.Unmarshal([]byte(text[start:end+1]), &env); err == nil {
					return env, nil
				}
			}
		}
	}
	return planEnvelope{Decision: "new", YAML: text}, nil
}

// ensureHumanDecision 在开启「关键方案由你拍板」却缺少人工审阅步骤时补一个 review 步骤，并接管原本直达 end 的流向。
func ensureHumanDecision(def *Definition) {
	for i := range def.Steps {
		if def.Steps[i].Mode == ModeReview {
			return
		}
	}
	decisionID := "user_decision"
	for i := 2; def.StepByID(decisionID) != nil; i++ {
		decisionID = fmt.Sprintf("user_decision_%d", i)
	}
	firstAuto := ""
	for i := range def.Steps {
		if def.Steps[i].Mode != ModeAuto {
			continue
		}
		if firstAuto == "" {
			firstAuto = def.Steps[i].ID
		}
		for j := range def.Steps[i].Outcomes {
			oc := &def.Steps[i].Outcomes[j]
			for k, to := range oc.To {
				if to == EndTarget {
					oc.To[k] = decisionID
				}
			}
		}
	}
	if firstAuto == "" {
		firstAuto = def.Steps[0].ID
		for j := range def.Steps[0].Outcomes {
			oc := &def.Steps[0].Outcomes[j]
			for k, to := range oc.To {
				if to == EndTarget {
					oc.To[k] = decisionID
				}
			}
		}
	}
	def.Steps = append(def.Steps, Step{
		ID:       decisionID,
		Name:     "由你拍板",
		Mode:     ModeReview,
		HandIn:   HandInNote,
		ReviewOf: firstAuto,
		Prompt:   "请检查上面的关键方案是否满足需求；同意则继续，不同意可打回修改。",
		Outcomes: []Outcome{
			{Name: "通过", To: Targets{EndTarget}},
			{Name: "打回", To: Targets{firstAuto}, Limit: def.Limits.SendBack},
		},
	})
}

// canonicalDefinition 返回用于输出 YAML 的副本：清掉已由 options 或 output 表达的旧写法重复字段，保持 format 2 整洁。
func canonicalDefinition(def Definition) *Definition {
	out := def
	out.Steps = append([]Step(nil), def.Steps...)
	for i := range out.Steps {
		st := out.Steps[i]
		if st.Output == "document" && st.HandIn == HandInDocument {
			st.HandIn = ""
		}
		if opt := st.Options; opt != nil {
			if opt.ReviewOf != "" && st.ReviewOf == opt.ReviewOf {
				st.ReviewOf = ""
			}
			if len(opt.Tools) > 0 && slices.Equal(st.Tools, opt.Tools) {
				st.Tools = nil
			}
			if opt.Host != "" && st.Host == opt.Host {
				st.Host = ""
			}
			if opt.Project != "" && st.Project == opt.Project {
				st.Project = ""
			}
			if opt.Role != "" && st.Role == opt.Role {
				st.Role = ""
			}
			if opt.ModelHint != "" && st.ModelHint == opt.ModelHint {
				st.ModelHint = ""
			}
			if opt.Permission != "" && st.Permission == opt.Permission {
				st.Permission = ""
			}
			if opt.Agent != "" && st.Agent == opt.Agent {
				st.Agent = ""
			}
			if opt.Model != "" && st.Model == opt.Model {
				st.Model = ""
			}
			if opt.Effort != "" && st.Effort == opt.Effort {
				st.Effort = ""
			}
		}
		out.Steps[i] = st
	}
	return &out
}

// Plan 调用模型生成或微调工作流；校验失败时把错误反馈给模型尝试修复；返回规整后的 YAML 与定义。
func Plan(ctx context.Context, call PlannerCall, opts PlanOptions) (PlanResult, error) {
	opts.Description = strings.TrimSpace(opts.Description)
	opts.RefineInstruction = strings.TrimSpace(opts.RefineInstruction)
	opts.BaseYAML = strings.TrimSpace(opts.BaseYAML)
	if opts.Description == "" && (opts.BaseYAML == "" || opts.RefineInstruction == "") {
		return PlanResult{}, ErrPlanEmpty
	}
	messages := BuildPlanMessages(opts)
	var lastErr error
	for attempt := 1; attempt <= planMaxAttempts; attempt++ {
		raw, err := call(ctx, messages)
		if err != nil {
			return PlanResult{}, err
		}
		env, decodeErr := decodePlanEnvelope(raw)
		if decodeErr != nil {
			lastErr = decodeErr
			continue
		}
		if strings.EqualFold(strings.TrimSpace(env.Decision), "reuse") && opts.BaseYAML == "" {
			for _, ref := range opts.Existing {
				if ref.ID != "" && strings.EqualFold(ref.ID, strings.TrimSpace(env.WorkflowID)) {
					def, parseErr := ParseDefinition(ref.YAML)
					if parseErr != nil {
						lastErr = parseErr
						break
					}
					return PlanResult{
						Name:              def.Name,
						ShortName:         def.ShortName,
						Summary:           clipPlanText(env.Summary, 200),
						Decision:          "reuse",
						MatchedWorkflowID: ref.ID,
						YAML:              strings.TrimSpace(ref.YAML),
						Definition:        def,
					}, nil
				}
			}
			lastErr = fmt.Errorf("模型引用了不存在的已有工作流 id %q", env.WorkflowID)
			messages = append(messages,
				model.Message{Role: "assistant", Content: raw},
				model.Message{Role: "user", Content: lastErr.Error() + "。请从给定的已有工作流 id 中选择，或返回 decision=new 生成新的 YAML。"},
			)
			continue
		}
		yamlText := strings.TrimSpace(env.YAML)
		def, parseErr := ParseDefinition(yamlText)
		if parseErr != nil {
			lastErr = parseErr
			if attempt == planMaxAttempts {
				break
			}
			messages = append(messages,
				model.Message{Role: "assistant", Content: raw},
				model.Message{Role: "user", Content: "上面的回复未通过校验：" + parseErr.Error() + "。请修正后只输出 JSON 对象（decision=new 和完整 yaml），不要附加解释或代码围栏。"},
			)
			continue
		}
		def.Format = 2
		if !opts.AllowParallel {
			def.Limits.MaxParallel = 1
		}
		if opts.HumanDecision {
			ensureHumanDecision(&def)
		}
		if err := NormalizeDefinition(&def); err != nil {
			lastErr = err
			if attempt == planMaxAttempts {
				break
			}
			messages = append(messages,
				model.Message{Role: "assistant", Content: raw},
				model.Message{Role: "user", Content: "补齐后的定义仍未通过校验：" + err.Error() + "，请修正 YAML。"},
			)
			continue
		}
		out, marshalErr := yaml.Marshal(canonicalDefinition(def))
		if marshalErr != nil {
			return PlanResult{}, fmt.Errorf("生成工作流 YAML 失败：%w", marshalErr)
		}
		canonical := string(out)
		if _, checkErr := ParseDefinition(canonical); checkErr != nil {
			return PlanResult{}, fmt.Errorf("生成的工作流无法通过校验：%w", checkErr)
		}
		decision := "new"
		if opts.BaseYAML != "" {
			decision = "refine"
		}
		return PlanResult{
			Name:       def.Name,
			ShortName:  def.ShortName,
			Summary:    clipPlanText(env.Summary, 200),
			Decision:   decision,
			YAML:       canonical,
			Definition: def,
		}, nil
	}
	return PlanResult{}, fmt.Errorf("模型生成的工作流未通过校验：%w", lastErr)
}
