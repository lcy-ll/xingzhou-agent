package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"xingzhou-agent/native/engine-go/internal/model"
)

const validPlanYAML = "name: 前后端并行开发\n" +
	"description: 并行实现前端与后端，最后集成审查\n" +
	"limits:\n  sendBack: 2\n  maxRounds: 100\n  maxDurationMinutes: 300\n  maxParallel: 3\n" +
	"steps:\n" +
	"  - id: design\n    name: 方案设计\n    mode: auto\n    prompt: 输出接口约定与目录结构。\n" +
	"    outcomes:\n      - name: 完成\n        to: [frontend, backend]\n" +
	"  - id: frontend\n    name: 前端实现\n    mode: auto\n    prompt: 按约定实现前端页面。\n" +
	"    outcomes:\n      - name: 完成\n        to: integrate\n" +
	"  - id: backend\n    name: 后端实现\n    mode: auto\n    prompt: 按约定实现后端接口。\n" +
	"    outcomes:\n      - name: 完成\n        to: integrate\n" +
	"  - id: integrate\n    name: 集成验证\n    mode: auto\n    prompt: 联调并运行测试。\n" +
	"    outcomes:\n      - name: 完成\n        to: end\n"

func TestBuildPlanMessagesReflectsOptions(t *testing.T) {
	msgs := BuildPlanMessages(PlanOptions{Description: "做个登录页", AllowParallel: false, HumanDecision: true})
	if len(msgs) != 2 || msgs[0].Role != "system" || msgs[1].Content != "做个登录页" {
		t.Fatalf("规划消息结构异常: %+v", msgs)
	}
	sys, _ := msgs[0].Content.(string)
	if !strings.Contains(sys, "不允许并行") || !strings.Contains(sys, "关键方案由你拍板") {
		t.Fatalf("系统提示应包含关闭并行与由你拍板约束: %s", sys)
	}
	msgs = BuildPlanMessages(PlanOptions{Description: "拆成两个并行任务", AllowParallel: true, HumanDecision: false})
	sys, _ = msgs[0].Content.(string)
	if !strings.Contains(sys, "允许并行") || strings.Contains(sys, "本次开启「关键方案由你拍板」") {
		t.Fatalf("系统提示应包含允许并行且不要求拍板: %s", sys)
	}
	msgs = BuildPlanMessages(PlanOptions{
		Description: "做方案", Existing: []PlanWorkflowRef{{ID: "wf1", Name: "方案流", Summary: "先收集再审核", YAML: validPlanYAML}},
	})
	sys, _ = msgs[0].Content.(string)
	if !strings.Contains(sys, "wf1") || !strings.Contains(sys, "方案流") {
		t.Fatalf("存在已有工作流时提示应列出可复用项: %s", sys)
	}
}

func TestPlanParsesFencedYAMLAndClampsParallel(t *testing.T) {
	var got []model.Message
	result, err := Plan(context.Background(), func(_ context.Context, messages []model.Message) (string, error) {
		got = messages
		return "```yaml\n" + validPlanYAML + "```", nil
	}, PlanOptions{Description: "前后端并行开发", AllowParallel: false, HumanDecision: false})
	if err != nil {
		t.Fatalf("规划失败: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("首次调用消息数不符: %d", len(got))
	}
	if result.Name != "前后端并行开发" || result.Definition.Limits.MaxParallel != 1 || result.Decision != "new" {
		t.Fatalf("关闭并行后 maxParallel 应钳制为 1: %+v", result.Definition.Limits)
	}
	if !strings.Contains(result.YAML, "id: design") || strings.Contains(result.YAML, "```") {
		t.Fatalf("输出 YAML 应已去除围栏并保留步骤: %s", result.YAML)
	}
	// 产出的 YAML 必须可再次通过校验
	if _, err := ParseDefinition(result.YAML); err != nil {
		t.Fatalf("规整后的 YAML 无法通过校验: %v", err)
	}
	if len(result.Definition.Steps) != 4 {
		t.Fatalf("步骤数异常: %d", len(result.Definition.Steps))
	}
}

func TestPlanRepairsInvalidYAMLOnce(t *testing.T) {
	calls := 0
	result, err := Plan(context.Background(), func(_ context.Context, messages []model.Message) (string, error) {
		calls++
		if calls == 1 {
			return "name: 坏定义\nsteps:\n  - id: a\n    outcomes:\n      - name: 完成\n        to: missing\n", nil
		}
		if len(messages) != 4 || messages[2].Role != "assistant" || !strings.Contains(messages[3].Content.(string), "未通过校验") {
			t.Fatalf("修复轮应附带上一版与校验错误: %+v", messages)
		}
		return validPlanYAML, nil
	}, PlanOptions{Description: "修复测试", AllowParallel: true})
	if err != nil {
		t.Fatalf("修复后应成功: %v", err)
	}
	if calls != 2 {
		t.Fatalf("应调用模型两次（首次失败 + 修复一次），实际 %d", calls)
	}
	if result.Definition.Limits.MaxParallel != 3 {
		t.Fatalf("允许并行时应保留模型给出的 maxParallel: %d", result.Definition.Limits.MaxParallel)
	}
}

func TestPlanFailsAfterTwoInvalidReplies(t *testing.T) {
	calls := 0
	_, err := Plan(context.Background(), func(context.Context, []model.Message) (string, error) {
		calls++
		return "not: [yaml", nil
	}, PlanOptions{Description: "坏回复"})
	if err == nil || calls != 2 {
		t.Fatalf("两次无效回复应失败且只调用两次: calls=%d err=%v", calls, err)
	}
	if _, err := Plan(context.Background(), func(context.Context, []model.Message) (string, error) {
		return "", nil
	}, PlanOptions{Description: "  "}); !errors.Is(err, ErrPlanEmpty) {
		t.Fatalf("空描述应返回 ErrPlanEmpty，实际 %v", err)
	}
}

func TestPlanHumanDecisionInsertsReviewStep(t *testing.T) {
	result, err := Plan(context.Background(), func(context.Context, []model.Message) (string, error) {
		return validPlanYAML, nil
	}, PlanOptions{Description: "实现功能并由你拍板", AllowParallel: true, HumanDecision: true})
	if err != nil {
		t.Fatalf("规划失败: %v", err)
	}
	review := result.Definition.StepByID("user_decision")
	if review == nil {
		t.Fatalf("缺少由你拍板步骤: %+v", result.Definition.Steps)
	}
	if review.Mode != ModeReview || review.ReviewOf != "design" {
		t.Fatalf("由你拍板步骤属性不符: %+v", review)
	}
	if len(review.Outcomes) != 2 || review.Outcomes[0].To[0] != EndTarget || review.Outcomes[1].To[0] != "design" {
		t.Fatalf("由你拍板 outcome 不符: %+v", review.Outcomes)
	}
	integrate := result.Definition.StepByID("integrate")
	if integrate == nil || integrate.Outcomes[0].To[0] != "user_decision" {
		t.Fatalf("终态步骤应先进入由你拍板: %+v", integrate)
	}
	if result.Definition.Format != 2 {
		t.Fatalf("生成的定义应标记 format 2: %d", result.Definition.Format)
	}
	// 已包含 review 步骤时不应重复插入
	withReview := strings.Replace(validPlanYAML, "name: 集成验证\n    mode: auto", "name: 人工确认\n    mode: review", 1)
	result2, err := Plan(context.Background(), func(context.Context, []model.Message) (string, error) {
		return withReview, nil
	}, PlanOptions{Description: "已有审阅步骤", HumanDecision: true})
	if err != nil {
		t.Fatalf("规划失败: %v", err)
	}
	if result2.Definition.StepByID("user_decision") != nil {
		t.Fatalf("已有审阅步骤时不应追加 user_decision: %+v", result2.Definition.Steps)
	}
}

func TestPlanMatchesExistingWorkflow(t *testing.T) {
	var asked []model.Message
	existing := []PlanWorkflowRef{{ID: "wf-1", Name: "收集与审核", Summary: "收集需求再审核", YAML: validPlanYAML}}
	result, err := Plan(context.Background(), func(_ context.Context, messages []model.Message) (string, error) {
		asked = messages
		return `{"decision":"reuse","workflowId":"wf-1","summary":"已有工作流完全匹配需求"}`, nil
	}, PlanOptions{Description: "收集需求并审核", AllowParallel: false, HumanDecision: true, Existing: existing})
	if err != nil {
		t.Fatalf("匹配失败: %v", err)
	}
	if result.Decision != "reuse" || result.MatchedWorkflowID != "wf-1" || result.Name != "前后端并行开发" {
		t.Fatalf("匹配结果不符: %+v", result)
	}
	if !strings.Contains(asked[0].Content.(string), "wf-1") {
		t.Fatalf("规划提示应列出可复用工作流: %s", asked[0].Content)
	}
	if !strings.Contains(result.YAML, "id: design") {
		t.Fatalf("复用应返回已有 YAML: %s", result.YAML)
	}
}

func TestPlanRefinesExistingYAML(t *testing.T) {
	result, err := Plan(context.Background(), func(_ context.Context, messages []model.Message) (string, error) {
		sys := messages[0].Content.(string)
		if !strings.Contains(sys, "微调现有工作流") || !strings.Contains(sys, "把集成验证拆成两步") {
			t.Fatalf("微调提示缺少原 YAML 或修改意见: %s", sys)
		}
		return `{"decision":"new","summary":"已拆分集成步骤","yaml":` + jsonString(validPlanYAML) + `}`, nil
	}, PlanOptions{BaseYAML: validPlanYAML, RefineInstruction: "把集成验证拆成两步", AllowParallel: true})
	if err != nil {
		t.Fatalf("微调失败: %v", err)
	}
	if result.Decision != "refine" || result.Summary != "已拆分集成步骤" || !strings.Contains(result.YAML, "id: design") {
		t.Fatalf("微调结果不符: %+v", result)
	}
}

func TestPlanReuseUnknownIDRetriesOrFails(t *testing.T) {
	calls := 0
	_, err := Plan(context.Background(), func(context.Context, []model.Message) (string, error) {
		calls++
		return `{"decision":"reuse","workflowId":"missing"}`, nil
	}, PlanOptions{
		Description: "需求",
		Existing:    []PlanWorkflowRef{{ID: "wf-1", Name: "A", YAML: validPlanYAML}},
	})
	if err == nil || calls != 2 {
		t.Fatalf("引用不存在的已有工作流应修复一次后失败: calls=%d err=%v", calls, err)
	}
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
