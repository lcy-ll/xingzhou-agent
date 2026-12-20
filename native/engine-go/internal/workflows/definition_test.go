package workflows

import (
	"errors"
	"strings"
	"testing"
)

const sampleWorkflowYAML = `name: 实现与审查
description: 先实现再审查，必要时打回
limits:
  sendBack: 2
  maxRounds: 30
  maxParallel: 2
steps:
  - id: implement
    name: 实现改动
    mode: auto
    handIn: note
    prompt: |
      根据任务说明完成实现。
      完成后回报结果。
    outcomes:
      - name: 完成
        to: review
  - id: review
    name: 审查
    mode: review
    reviewOf: implement
    outcomes:
      - name: 通过
        to: end
      - name: 打回
        to: implement
  - id: document
    name: 补文档
    handIn: document
    outcomes:
      - name: 交文档
        to: [review, end]
`

func TestParseDefinitionValid(t *testing.T) {
	def, err := ParseDefinition(sampleWorkflowYAML)
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	if def.Name != "实现与审查" {
		t.Fatalf("名称不符: %q", def.Name)
	}
	if def.Limits.SendBack != 2 || def.Limits.MaxRounds != 30 || def.Limits.MaxParallel != 2 {
		t.Fatalf("limits 不符: %+v", def.Limits)
	}
	if len(def.Steps) != 3 {
		t.Fatalf("步骤数不符: %d", len(def.Steps))
	}
	impl := def.StepByID("implement")
	if impl == nil || impl.Mode != ModeAuto || impl.HandIn != HandInNote {
		t.Fatalf("implement 步骤异常: %+v", impl)
	}
	if !strings.Contains(impl.Prompt, "完成后回报结果。") {
		t.Fatalf("块标量 prompt 未正确解析: %q", impl.Prompt)
	}
	if impl.Outcomes[0].Limit != 2 {
		t.Fatalf("未指定 limit 应回落到 limits.sendBack=2，实际 %d", impl.Outcomes[0].Limit)
	}
	review := def.StepByID("review")
	if review == nil || !review.NeedsHuman() || review.ReviewOf != "implement" {
		t.Fatalf("review 步骤异常: %+v", review)
	}
	doc := def.StepByID("document")
	if doc == nil || len(doc.Outcomes[0].To) != 2 || doc.Outcomes[0].To[0] != "review" || doc.Outcomes[0].To[1] != EndTarget {
		t.Fatalf("并行去向解析异常: %+v", doc.Outcomes[0].To)
	}
	if def.StepIndex("missing") != -1 || def.StepIndex("review") != 1 {
		t.Fatalf("StepIndex 异常")
	}
}

func TestParseDefinitionDefaults(t *testing.T) {
	def, err := ParseDefinition("name: 简单\nsteps:\n  - id: only\n    outcomes:\n      - name: done\n        to: end\n")
	if err != nil {
		t.Fatalf("解析失败: %v", err)
	}
	st := def.Steps[0]
	if st.Mode != ModeAuto || st.HandIn != HandInNote || st.Name != "only" {
		t.Fatalf("默认值未补齐: %+v", st)
	}
	if def.Limits.SendBack != DefaultSendBack || def.Limits.MaxRounds != DefaultMaxRounds ||
		def.Limits.MaxDurationMinutes != DefaultMaxMinutes || def.Limits.MaxParallel != DefaultMaxParallel {
		t.Fatalf("limits 默认值未补齐: %+v", def.Limits)
	}
}

func TestParseDefinitionErrors(t *testing.T) {
	cases := []struct {
		name string
		yaml string
		want string
	}{
		{"空定义", "  ", "定义为空"},
		{"缺少名称", "steps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: end\n", "缺少 name"},
		{"未知字段", "name: x\nfoo: 1\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: end\n", "YAML 解析失败"},
		{"步骤为空", "name: x\nsteps: []\n", "steps 不能为空"},
		{"缺少步骤 id", "name: x\nsteps:\n  - name: a\n", "缺少 id"},
		{"保留 id", "name: x\nsteps:\n  - id: end\n", "保留字"},
		{"重复 id", "name: x\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: end\n  - id: a\n    outcomes:\n      - name: ok\n        to: end\n", "重复"},
		{"非法 mode", "name: x\nsteps:\n  - id: a\n    mode: fast\n    outcomes:\n      - name: ok\n        to: end\n", "mode"},
		{"非法 handIn", "name: x\nsteps:\n  - id: a\n    handIn: zip\n    outcomes:\n      - name: ok\n        to: end\n", "handIn"},
		{"缺少 outcomes", "name: x\nsteps:\n  - id: a\n", "至少需要一个 outcome"},
		{"空 outcome 名称", "name: x\nsteps:\n  - id: a\n    outcomes:\n      - to: end\n", "缺少 name"},
		{"重复 outcome", "name: x\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: end\n      - name: ok\n        to: end\n", "重复"},
		{"缺少去向", "name: x\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n", "缺少 to"},
		{"未知去向", "name: x\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: ghost\n", "不存在的步骤"},
		{"重复去向", "name: x\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: [a, a]\n", "重复指向"},
		{"reviewOf 未知", "name: x\nsteps:\n  - id: a\n    reviewOf: ghost\n    outcomes:\n      - name: ok\n        to: end\n", "reviewOf"},
		{"reviewOf 指向自己", "name: x\nsteps:\n  - id: a\n    reviewOf: a\n    outcomes:\n      - name: ok\n        to: end\n", "不能指向自己"},
		{"limit 过大", "name: x\nlimits:\n  sendBack: 99\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: end\n", "sendBack"},
		{"maxParallel 过大", "name: x\nlimits:\n  maxParallel: 20\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: end\n", "maxParallel"},
		{"maxRounds 过大", "name: x\nlimits:\n  maxRounds: 99999\nsteps:\n  - id: a\n    outcomes:\n      - name: ok\n        to: end\n", "maxRounds"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := ParseDefinition(c.yaml)
			if err == nil {
				t.Fatalf("应返回错误")
			}
			if !errors.Is(err, ErrInvalidDefinition) {
				t.Fatalf("错误应包裹 ErrInvalidDefinition，实际: %v", err)
			}
			if !strings.Contains(err.Error(), c.want) {
				t.Fatalf("错误信息应包含 %q，实际: %v", c.want, err)
			}
		})
	}
}

func TestNormalizeDefinitionNil(t *testing.T) {
	if err := NormalizeDefinition(nil); !errors.Is(err, ErrInvalidDefinition) {
		t.Fatalf("nil 定义应返回 ErrInvalidDefinition，实际: %v", err)
	}
}
