package task

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"
)

type stubGroupRunner struct {
	mu     sync.Mutex
	inputs []RunInput
}

func (r *stubGroupRunner) Models() []Model {
	return []Model{{ID: "m1", Name: "Model 1"}}
}

func (r *stubGroupRunner) Validate(string, *string) error { return nil }

func (r *stubGroupRunner) Run(ctx context.Context, input RunInput, emit func(Update)) error {
	r.mu.Lock()
	r.inputs = append(r.inputs, input)
	r.mu.Unlock()
	if input.OnStartWork != nil && strings.Contains(input.RoleMD, "触发工作") {
		_, _ = input.OnStartWork(ctx, StartWorkRequest{
			Title:       "群内派发任务",
			ProjectPath: "/tmp/demo",
			Prompt:      "检查接口",
		})
	}
	emit(Update{Text: "来自 " + input.BotName + " 的群聊回复"})
	return nil
}

type stubBotLookup struct {
	bots map[string]*BotProfile
}

func (l *stubBotLookup) LookupBot(id string) (*BotProfile, bool) {
	p, ok := l.bots[id]
	return p, ok
}

// 4) 群聊成员解析新版 Bot（支持 BotLookup、ROLE.md 注入与 start_work 结果摘要回写到群）。
func TestGroupSupportsNewBotsAndWorkSummaryWriteback(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	runner := &stubGroupRunner{}
	svc := New(ctx, runner)

	workDoneCh := make(chan struct{}, 1)
	lookup := &stubBotLookup{
		bots: map[string]*BotProfile{
			"bot:b_alpha": {
				ID:      "b_alpha",
				Handle:  "alpha",
				Name:    "阿尔法",
				ModelID: "m1",
				RoleMD:  "# 阿尔法\n请触发工作会话。",
				StartWork: func(_ context.Context, req StartWorkRequest, onDone func(title, status, summary string)) (StartWorkResult, error) {
					if onDone != nil {
						onDone(req.Title, "done", "接口检查全部通过。")
					}
					select {
					case workDoneCh <- struct{}{}:
					default:
					}
					return StartWorkResult{WorkID: "w_1", SessionID: "s_1", Status: "running"}, nil
				},
			},
			"bot:b_beta": {
				ID:      "b_beta",
				Handle:  "beta",
				Name:    "贝塔",
				ModelID: "m1",
				RoleMD:  "# 贝塔\n专注架构评审。",
			},
		},
	}
	svc.SetBotLookup(lookup)

	group, err := svc.CreateGroup(GroupInput{
		Name:      "新版 Bot 群聊",
		MemberIDs: []string{"bot:b_alpha", "bot:b_beta"},
	})
	if err != nil {
		t.Fatalf("CreateGroup 失败: %v", err)
	}
	if len(group.Members) != 2 || group.Members[0].Handle != "alpha" || group.Members[1].Handle != "beta" {
		t.Fatalf("群聊成员解析异常: %+v", group.Members)
	}

	if _, err := svc.SendGroupMessage(GroupSendInput{
		GroupID:         group.ID,
		ClientMessageID: "cm_v2_1",
		Text:            "请大家评审一下新方案",
	}); err != nil {
		t.Fatalf("SendGroupMessage 失败: %v", err)
	}

	// 等待异步群聊任务与 work summary 回写完成
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		detail, err := svc.GroupDetail(group.ID)
		if err == nil && !detail.Group.Running && len(detail.Messages) >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	runner.mu.Lock()
	gotInputs := append([]RunInput(nil), runner.inputs...)
	runner.mu.Unlock()
	if len(gotInputs) < 2 {
		t.Fatalf("预期 2 位新版 Bot 均执行回复，实际 %d", len(gotInputs))
	}
	hasAlphaRole := false
	for _, in := range gotInputs {
		if strings.Contains(in.RoleMD, "请触发工作会话") {
			hasAlphaRole = true
		}
	}
	if !hasAlphaRole {
		t.Fatalf("群聊执行未注入新版 Bot 的 ROLE.md: %+v", gotInputs)
	}

	detail, err := svc.GroupDetail(group.ID)
	if err != nil {
		t.Fatalf("GroupDetail 失败: %v", err)
	}
	foundSummary := false
	for _, m := range detail.Messages {
		for _, turn := range m.Turns {
			if strings.Contains(turn.Text, "接口检查全部通过") {
				foundSummary = true
			}
		}
	}
	if !foundSummary {
		t.Fatalf("群聊未收到 start_work 结果摘要回写: %+v", detail.Messages)
	}
}
