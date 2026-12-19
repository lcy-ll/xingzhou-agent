package task

import "testing"

func TestParseStanceFallsBackToBareJSON(t *testing.T) {
	input := "结论如下。\n\n{\"kind\":\"propose\",\"proposal\":\"P6：接受 P5 并补充约束\",\"summary\":\"接受 P5\"}"
	clean, stance := parseGroupStance(input)
	if clean != "结论如下。" {
		t.Fatalf("裸 JSON 立场应从正文剥离，实际正文 %q", clean)
	}
	if stance == nil || stance.Kind != "propose" || stance.Proposal != "P6：接受 P5 并补充约束" || stance.Summary != "接受 P5" {
		t.Fatalf("裸 JSON 立场解析异常: %+v", stance)
	}
}

func TestParseStanceFallsBackToJSONFence(t *testing.T) {
	input := "同意方案。\n```json\n{\"kind\":\"agree\",\"proposalId\":\"p2\",\"summary\":\"同意 P2\"}\n```"
	clean, stance := parseGroupStance(input)
	if clean != "同意方案。" {
		t.Fatalf("json 围栏立场应从正文剥离，实际正文 %q", clean)
	}
	if stance == nil || stance.Kind != "agree" || stance.ProposalID != "P2" || stance.Summary != "同意 P2" {
		t.Fatalf("json 围栏立场解析异常: %+v", stance)
	}
}

func TestParseStanceKeepsOrdinaryCodeBlock(t *testing.T) {
	input := "示例：\n```json\n{\"name\":\"demo\"}\n```"
	clean, stance := parseGroupStance(input)
	if clean != input || stance != nil {
		t.Fatalf("普通代码块不应被当作立场剥离: clean=%q stance=%+v", clean, stance)
	}
}

func TestParseStanceMalformedBareJSONKeepsText(t *testing.T) {
	input := "正文\n{\"kind\":\"propose\",\"proposal\":"
	clean, stance := parseGroupStance(input)
	if clean != input || stance != nil {
		t.Fatalf("非法裸 JSON 不应破坏正文: clean=%q stance=%+v", clean, stance)
	}
}
