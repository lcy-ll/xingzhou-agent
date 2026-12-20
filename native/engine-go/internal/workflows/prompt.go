// 步骤指令拼装：把工作流定义、步骤要求、历史结果与打回意见拼成写给步骤智能体的说明（纯函数）。
package workflows

import (
	"fmt"
	"strings"
)

// StepPromptInput 描述生成步骤首条指令所需的上下文。
type StepPromptInput struct {
	Definition *Definition
	State      *TaskState
	Round      *Round
	TaskTitle  string
	TaskText   string
	Project    string
	Worktree   string
}

// ArrowQuota 描述某个 outcome 的一处去向及剩余可打回次数。
type ArrowQuota struct {
	Target   string
	SendBack bool
	Used     int
	Limit    int
}

// Quota 计算步骤某 outcome 各去向的打回额度；非打回箭头 SendBack 为 false。
func Quota(def *Definition, st *TaskState, stepID, outcomeName string) []ArrowQuota {
	step := def.StepByID(stepID)
	if step == nil {
		return nil
	}
	oc := step.OutcomeByName(outcomeName)
	if oc == nil {
		return nil
	}
	fromIdx := def.StepIndex(stepID)
	out := make([]ArrowQuota, 0, len(oc.To))
	for _, to := range oc.To {
		if to == EndTarget {
			out = append(out, ArrowQuota{Target: EndTarget})
			continue
		}
		toIdx := def.StepIndex(to)
		used := 0
		if toIdx <= fromIdx {
			used = st.Arrows[ArrowKey(stepID, outcomeName, to)]
		}
		out = append(out, ArrowQuota{
			Target:   to,
			SendBack: toIdx <= fromIdx,
			Used:     used,
			Limit:    oc.Limit,
		})
	}
	return out
}

// BuildStepPrompt 生成步骤会话的首条指令；内容只包含定义、任务说明与已发生轮次的摘要。
func BuildStepPrompt(in StepPromptInput) string {
	def := in.Definition
	if def == nil || in.Round == nil {
		return ""
	}
	step := def.StepByID(in.Round.StepID)
	if step == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "你正在执行工作流「%s」中的步骤「%s」（步骤 id：%s，第 %d 次尝试）。\n\n", def.Name, step.Name, step.ID, in.Round.Attempt)

	b.WriteString("## 任务\n")
	if strings.TrimSpace(in.TaskTitle) != "" {
		fmt.Fprintf(&b, "标题：%s\n", strings.TrimSpace(in.TaskTitle))
	}
	if strings.TrimSpace(in.TaskText) != "" {
		fmt.Fprintf(&b, "说明：%s\n", strings.TrimSpace(in.TaskText))
	}
	if strings.TrimSpace(in.Project) != "" {
		fmt.Fprintf(&b, "项目目录：%s\n", in.Project)
	}
	if strings.TrimSpace(in.Worktree) != "" {
		fmt.Fprintf(&b, "工作树：%s\n", in.Worktree)
	}
	b.WriteString("\n")

	b.WriteString("## 本步骤要求\n")
	if strings.TrimSpace(step.Prompt) != "" {
		b.WriteString(strings.TrimSpace(step.Prompt))
		b.WriteString("\n")
	} else {
		b.WriteString("（未填写额外要求，请根据任务说明完成本步骤。）\n")
	}
	if strings.TrimSpace(step.Role) != "" {
		fmt.Fprintf(&b, "角色：%s\n", strings.TrimSpace(step.Role))
	}
	if strings.TrimSpace(step.Hint) != "" {
		fmt.Fprintf(&b, "提示：%s\n", strings.TrimSpace(step.Hint))
	}
	switch step.HandIn {
	case HandInDocument:
		b.WriteString("交付要求：必须产出文档，并在 report_step 时填写 documentRef（文档标识或路径）。\n")
	case HandInOutcome:
		b.WriteString("交付要求：以结论作为交付物，在 report_step 的 note 中写清结论。\n")
	default:
		b.WriteString("交付要求：在 report_step 的 note 中写清本次完成情况。\n")
	}
	b.WriteString("\n")

	if history := priorSummary(def, in.State, in.Round); history != "" {
		b.WriteString("## 此前轮次结果\n")
		b.WriteString(history)
		b.WriteString("\n")
	}

	b.WriteString("## 可选结果\n")
	b.WriteString("完成后必须调用 report_step 回报，且只能在下列 outcome 中选择一个：\n")
	for _, oc := range step.Outcomes {
		fmt.Fprintf(&b, "- %s → ", oc.Name)
		parts := make([]string, 0, len(oc.To))
		quotas := Quota(def, in.State, step.ID, oc.Name)
		for i, to := range oc.To {
			if to == EndTarget {
				parts = append(parts, "结束任务")
				continue
			}
			target := def.StepByID(to)
			name := to
			if target != nil {
				name = fmt.Sprintf("步骤 %s（%s）", target.ID, target.Name)
			}
			if i < len(quotas) && quotas[i].SendBack {
				parts = append(parts, fmt.Sprintf("回到 %s（可打回，已用 %d / 上限 %d）", name, quotas[i].Used, quotas[i].Limit))
			} else {
				parts = append(parts, "进入 "+name)
			}
		}
		b.WriteString(strings.Join(parts, "；"))
		b.WriteString("\n")
	}
	b.WriteString("\n")

	if step.Mode == ModeCollab {
		b.WriteString("## 协作说明\n本步骤支持与用户多轮协作：先按用户要求推进，用户确认后再由用户完成本步骤。\n\n")
	}

	b.WriteString("## 约束\n")
	b.WriteString("- 只能通过 report_step 提交本步骤结果，不能自行开始、跳过或结束其他步骤。\n")
	b.WriteString("- 回报被拒绝时，按返回的错误修正后重新回报。\n")
	return b.String()
}

// priorSummary 汇总当前轮次之前已完成轮次的 outcome、备注、文档与交付物。
func priorSummary(def *Definition, st *TaskState, current *Round) string {
	if st == nil || current == nil {
		return ""
	}
	var b strings.Builder
	// 倒序展示最近 8 条已完成轮次，避免长流程把提示词撑得过大。
	shown := 0
	for i := len(st.Rounds) - 1; i >= 0 && shown < 8; i-- {
		r := st.Rounds[i]
		if r.ID == current.ID || r.Status != RoundDone {
			continue
		}
		shown++
		step := def.StepByID(r.StepID)
		stepName := r.StepID
		if step != nil {
			stepName = step.Name
		}
		fmt.Fprintf(&b, "- 步骤 %s（%s）第 %d 次：outcome=%s\n", r.StepID, stepName, r.Attempt, r.Outcome)
		if strings.TrimSpace(r.Note) != "" {
			fmt.Fprintf(&b, "  备注：%s\n", strings.TrimSpace(r.Note))
		}
		if strings.TrimSpace(r.DocumentRef) != "" {
			fmt.Fprintf(&b, "  文档：%s\n", strings.TrimSpace(r.DocumentRef))
		}
		if len(r.Deliverables) > 0 {
			fmt.Fprintf(&b, "  交付物：%s\n", strings.Join(r.Deliverables, "、"))
		}
		if strings.TrimSpace(r.Comment) != "" {
			fmt.Fprintf(&b, "  人工意见：%s\n", strings.TrimSpace(r.Comment))
		}
	}
	return b.String()
}
