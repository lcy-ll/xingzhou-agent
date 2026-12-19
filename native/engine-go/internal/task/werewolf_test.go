package task

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/game/werewolf"
	"xingzhou-agent/native/engine-go/internal/storage"
)

var (
	wwSeatRe   = regexp.MustCompile(`你是 (\d+) 号`)
	wwTargetRe = regexp.MustCompile(`target 从(?:以下座位选：| )(\d+) 号`)
)

// werewolfScriptRunner 按提示词中的阶段与候选座位生成合法动作，驱动一局 4 人局跑到结束。
func werewolfScriptRunner() *scriptRunner {
	return &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(_ context.Context, input RunInput, emit func(Update)) error {
			prompt := ""
			if len(input.Turns) > 0 {
				prompt = input.Turns[0].Text
			}
			seat := 0
			if m := wwSeatRe.FindStringSubmatch(prompt); len(m) == 2 {
				fmt.Sscanf(m[1], "%d", &seat)
			}
			target := 0
			if m := wwTargetRe.FindStringSubmatch(prompt); len(m) == 2 {
				fmt.Sscanf(m[1], "%d", &target)
			}
			var payload string
			switch {
			case strings.Contains(prompt, "狼人行动"):
				payload = fmt.Sprintf(`{"thought":"先刀一个","action":"kill","target":%d,"speech":""}`, target)
			case strings.Contains(prompt, "预言家查验"):
				payload = fmt.Sprintf(`{"thought":"查一下","action":"check","target":%d,"speech":""}`, target)
			case strings.Contains(prompt, "白天发言"):
				payload = fmt.Sprintf(`{"thought":"先听听大家怎么说","action":"speak","target":0,"speech":"我是 %d 号，我先过，看看后面谁有问题。"}`, seat)
			case strings.Contains(prompt, "投票放逐"):
				payload = fmt.Sprintf(`{"thought":"跟着走","action":"vote","target":%d,"speech":""}`, target)
			case strings.Contains(prompt, "女巫行动"):
				payload = `{"thought":"先不用药","action":"pass","target":0,"speech":""}`
			default:
				payload = `{"thought":"再看看","action":"pass","target":0,"speech":""}`
			}
			emit(Update{Text: "```werewolf\n" + payload + "\n```"})
			return nil
		},
	}
}

func waitWerewolfDone(t *testing.T, svc *Service, groupID string) WerewolfGameView {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		view, err := svc.Werewolf(groupID)
		if err == nil && view != nil && view.Status != werewolfStatusRunning {
			return *view
		}
		time.Sleep(15 * time.Millisecond)
	}
	view, _ := svc.Werewolf(groupID)
	t.Fatalf("等待狼人杀对局结束超时，当前: %+v", view)
	return WerewolfGameView{}
}

func TestWerewolfValidatesGroupAndSeats(t *testing.T) {
	svc := New(context.Background(), werewolfScriptRunner())
	proj, err := svc.AddProject(t.TempDir(), "demo")
	if err != nil {
		t.Fatal(err)
	}
	// 绑定项目的群聊不允许开狼人杀。
	botA, _ := svc.CreateBot(BotInput{Name: "甲", ProjectID: proj.ID, ModelID: "m1"})
	botB, _ := svc.CreateBot(BotInput{Name: "乙", ProjectID: proj.ID, ModelID: "m1"})
	bound, err := svc.CreateGroup(GroupInput{ProjectID: proj.ID, Name: "项目群", MemberIDs: []string{botA.ID, botB.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.StartWerewolf(bound.ID); err == nil || !strings.Contains(err.Error(), "未绑定项目") {
		t.Fatalf("绑定项目的群聊应被拒绝，实际 %v", err)
	}
	// 未绑定项目群聊：2 人不足 4 人，应拒绝。
	freeA, _ := svc.CreateBot(BotInput{Name: "丙", ModelID: "m1"})
	freeB, _ := svc.CreateBot(BotInput{Name: "丁", ModelID: "m1"})
	small, err := svc.CreateGroup(GroupInput{Name: "小群", MemberIDs: []string{freeA.ID, freeB.ID}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.StartWerewolf(small.ID); err == nil {
		t.Fatal("2 人群聊不应允许开局")
	}
}

func TestWerewolfFullGameRunsAndReviewLogs(t *testing.T) {
	svc := New(context.Background(), werewolfScriptRunner())
	ids := make([]string, 0, 4)
	names := []string{"甲", "乙", "丙", "丁"}
	for _, name := range names {
		bot, err := svc.CreateBot(BotInput{Name: name, ModelID: "m1"})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, bot.ID)
	}
	group, err := svc.CreateGroup(GroupInput{Name: "狼人杀测试群", MemberIDs: ids})
	if err != nil {
		t.Fatal(err)
	}
	view, err := svc.StartWerewolf(group.ID)
	if err != nil {
		t.Fatalf("开局失败: %v", err)
	}
	if len(view.Seats) != 4 || view.Status != werewolfStatusRunning {
		t.Fatalf("开局视图不符: %+v", view)
	}
	if _, err := svc.StartWerewolf(group.ID); err == nil {
		t.Fatal("进行中的对局不应允许重复开局")
	}
	done := waitWerewolfDone(t, svc, group.ID)
	if done.Winner == "" || done.WinnerLabel == "" {
		t.Fatalf("结束视图缺少胜负信息: %+v", done)
	}
	hasSpeech, hasThought := false, false
	for _, line := range done.Lines {
		if line.Kind == "speech" && line.Text != "" {
			hasSpeech = true
		}
		if line.Kind == "thought" && line.Text != "" {
			hasThought = true
		}
	}
	if !hasSpeech || !hasThought {
		t.Fatalf("复盘日志缺少发言或内心独白: speech=%v thought=%v lines=%d", hasSpeech, hasThought, len(done.Lines))
	}
	// 重新开局应替换上一局并正常结束。
	if _, err := svc.StartWerewolf(group.ID); err != nil {
		t.Fatalf("结束后重新开局失败: %v", err)
	}
	waitWerewolfDone(t, svc, group.ID)
}

func TestParseWerewolfReplyFallbacks(t *testing.T) {
	reply := parseWerewolfReply("speech", "```werewolf\n{\"thought\":\"怀疑二号\",\"action\":\"speak\",\"target\":0,\"speech\":\"我觉得 2 号很可疑。\"}\n```")
	if reply.Action != "speak" || reply.Speech != "我觉得 2 号很可疑。" || reply.Thought != "怀疑二号" {
		t.Fatalf("标准围栏解析不符: %+v", reply)
	}
	// 发言阶段没有代码块时整段文本作为台词兜底。
	raw := parseWerewolfReply("speech", "我投 3 号，他一直不说话。")
	if raw.Action != "speak" || !raw.Fallback || raw.Speech == "" {
		t.Fatalf("纯文本发言兜底不符: %+v", raw)
	}
	// 动作阶段格式无效时应回退为默认动作，不误选目标。
	bad := parseWerewolfReply("vote", "我弃票")
	if bad.Action != "" || bad.Target != 0 || bad.Fallback != true {
		t.Fatalf("无效动作回退不符: %+v", bad)
	}
}

func TestWerewolfPersistenceRestore(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dataDir := t.TempDir()
	db, err := storage.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	svc, err := NewPersistent(ctx, werewolfScriptRunner(), db)
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]string, 0, 4)
	for _, name := range []string{"甲", "乙", "丙", "丁"} {
		bot, err := svc.CreateBot(BotInput{Name: name, ModelID: "m1"})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, bot.ID)
	}
	group, err := svc.CreateGroup(GroupInput{Name: "持久化狼群", MemberIDs: ids})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.StartWerewolf(group.ID); err != nil {
		t.Fatalf("开局失败: %v", err)
	}
	done := waitWerewolfDone(t, svc, group.ID)
	svc.Wait()
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	db2, err := storage.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer db2.Close()
	svc2, err := NewPersistent(ctx, werewolfScriptRunner(), db2)
	if err != nil {
		t.Fatal(err)
	}
	defer svc2.Wait()
	restored, err := svc2.Werewolf(group.ID)
	if err != nil || restored == nil {
		t.Fatalf("重启后未恢复狼人杀记录: %v", err)
	}
	if restored.Status != werewolfStatusFinished || restored.Winner != done.Winner || len(restored.Lines) != len(done.Lines) {
		t.Fatalf("重启后对局记录不一致: restored=%+v done=%+v", restored, done)
	}
}

func TestWerewolfHunterExiledCanShoot(t *testing.T) {
	svc := New(context.Background(), werewolfScriptRunner())
	ids := make([]string, 0, 7)
	for i := 0; i < 7; i++ {
		bot, err := svc.CreateBot(BotInput{Name: fmt.Sprintf("玩家%d", i+1), ModelID: "m1"})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, bot.ID)
	}
	group, err := svc.CreateGroup(GroupInput{Name: "猎人局", MemberIDs: ids})
	if err != nil {
		t.Fatal(err)
	}
	gs := svc.groups[group.ID]
	members := svc.groupMembersLocked(&gs.group)
	seats := make([]werewolf.SeatInput, 0, len(members))
	for _, m := range members {
		seats = append(seats, werewolf.SeatInput{BotID: m.BotID, Name: m.Name})
	}
	state, err := werewolf.New(7, seats)
	if err != nil {
		t.Fatal(err)
	}
	hunter := 0
	for i := range state.Seats {
		if state.Seats[i].Role == werewolf.RoleHunter {
			state.Seats[i].Alive = false
			hunter = state.Seats[i].Seat
			break
		}
	}
	if hunter == 0 {
		t.Fatal("7 人局应包含猎人")
	}
	// 模拟猎人被投票放逐后的开枪阶段：猎人已出局但必须仍能行动，不能中断对局。
	state.Phase = werewolf.PhaseHunter
	state.HunterSeat = hunter
	state.HunterAfter = "exile"
	now := time.Now().UTC()
	g := &werewolfGame{GroupID: group.ID, GroupName: group.Name, Status: werewolfStatusRunning, State: *state, CreatedAt: now, UpdatedAt: now}
	svc.mu.Lock()
	svc.werewolfGames[group.ID] = g
	err = svc.advanceWerewolfLocked(gs, g)
	svc.mu.Unlock()
	if err != nil {
		t.Fatalf("推进猎人阶段失败: %v", err)
	}
	done := waitWerewolfDone(t, svc, group.ID)
	if done.Status == werewolfStatusFailed {
		t.Fatalf("猎人开枪阶段不应中断对局: %s", done.Error)
	}
	shot := false
	for _, line := range done.Lines {
		if strings.Contains(line.Text, "对局中断") {
			t.Fatalf("对局不应中断: %s", line.Text)
		}
		if line.Kind == "action" && (strings.Contains(line.Text, "放弃开枪") || strings.Contains(line.Text, "开枪带走")) {
			shot = true
		}
	}
	if !shot {
		t.Fatal("应记录猎人开枪动作")
	}
}

func TestWerewolfStopThenRestart(t *testing.T) {
	release := make(chan struct{})
	runner := &scriptRunner{
		models: []Model{{ID: "m1", Name: "Model 1"}},
		handler: func(ctx context.Context, input RunInput, emit func(Update)) error {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-release:
				emit(Update{Text: "```werewolf\n{\"thought\":\"过\",\"action\":\"pass\",\"target\":0,\"speech\":\"过。\"}\n```"})
				return nil
			}
		},
	}
	svc := New(context.Background(), runner)
	ids := make([]string, 0, 4)
	for i := 0; i < 4; i++ {
		bot, err := svc.CreateBot(BotInput{Name: fmt.Sprintf("玩家%d", i+1), ModelID: "m1"})
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, bot.ID)
	}
	group, err := svc.CreateGroup(GroupInput{Name: "停止重开群", MemberIDs: ids})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.StartWerewolf(group.ID); err != nil {
		t.Fatalf("开局失败: %v", err)
	}
	if _, err := svc.StopWerewolf(group.ID); err != nil {
		t.Fatalf("停止对局失败: %v", err)
	}
	restarted, err := svc.StartWerewolf(group.ID)
	if err != nil {
		t.Fatalf("停止后重新开局失败: %v", err)
	}
	if restarted.Status != werewolfStatusRunning {
		t.Fatalf("重新开局后状态应为进行中，实际 %s", restarted.Status)
	}
	if _, err := svc.StopWerewolf(group.ID); err != nil {
		t.Fatal(err)
	}
	close(release)
}
