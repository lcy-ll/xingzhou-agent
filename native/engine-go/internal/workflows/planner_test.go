package workflows

import (
	"context"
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
	msgs := BuildPlanMessages(PlanOptions{Description: "做个登录页", AllowParallel: false, AutoReview: true})
	if len(msgs) != 2 || msgs[0].Role != "system" || msgs[1].Content != "做个登录页" {
		t.Fatalf("规划消息结构异常: %+v", msgs)
	}
	sys, _ := msgs[0].Content.(string)
	if !strings.Contains(sys, "不允许并行") || !strings.Contains(sys, "自动审查") {
		t.Fatalf("系统提示应包含关闭并行与自动审查约束: %s", sys)
	}
	msgs = BuildPlanMessages(PlanOptions{Description: "拆成两个并行任务", AllowParallel: true, AutoReview: false})
	sys, _ = msgs[0].Content.(string)
	if !strings.Contains(sys, "允许并行") || strings.Contains(sys, "本次开启自动审查") {
		t.Fatalf("系统提示应包含允许并行且不要求审查: %s", sys)
	}
}

func TestPlanParsesFencedYAMLAndClampsParallel(t *testing.T) {
	var got []model.Message
	result, err := Plan(context.Background(), func(_ context.Context, messages []model.Message) (string, error) {
		got = messages
		return "```yaml\n" + validPlanYAML + "```", nil
	}, PlanOptions{Description: "前后端并行开发", AllowParallel: false, AutoReview: false})
	if err != nil {
		t.Fatalf("规划失败: %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("首次调用消息数不符: %d", len(got))
	}
	if result.Name != "前后端并行开发" || result.Definition.Limits.MaxParallel != 1 {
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

func TestPlanAutoReviewInsertsReviewStep(t *testing.T) {
	result, err := Plan(context.Background(), func(context.Context, []model.Message) (string, error) {
		return validPlanYAML, nil
	}, PlanOptions{Description: "实现功能并自动审查", AllowParallel: true, AutoReview: true})
	if err != nil {
		t.Fatalf("规划失败: %v", err)
	}
	review := result.Definition.StepByID("auto_review")
	if review == nil {
		t.Fatalf("缺少自动审查步骤: %+v", result.Definition.Steps)
	}
	if review.Mode != ModeAuto || review.ReviewOf != "design" {
		t.Fatalf("自动审查步骤属性不符: %+v", review)
	}
	if len(review.Outcomes) != 2 || review.Outcomes[0].To[0] != EndTarget || review.Outcomes[1].To[0] != "design" {
		t.Fatalf("自动审查 outcome 不符: %+v", review.Outcomes)
	}
	integrate := result.Definition.StepByID("integrate")
	if integrate == nil || integrate.Outcomes[0].To[0] != "auto_review" {
		t.Fatalf("终态步骤应先进入自动审查: %+v", integrate)
	}
	// 已包含审查步骤时不应重复插入
	withReview := strings.Replace(validPlanYAML, "name: 集成验证", "name: 自动审查", 1)
	result2, err := Plan(context.Background(), func(context.Context, []model.Message) (string, error) {
		return withReview, nil
	}, PlanOptions{Description: "已有审查步骤", AutoReview: true})
	if err != nil {
		t.Fatalf("规划失败: %v", err)
	}
	if result2.Definition.StepByID("auto_review") != nil {
		t.Fatalf("已有审查步骤时不应追加 auto_review: %+v", result2.Definition.Steps)
	}
}
