package werewolf

import "testing"

func TestRolesForSeats(t *testing.T) {
	want := map[int]map[Role]int{
		4: {RoleWolf: 1, RoleSeer: 1, RoleVillager: 2},
		5: {RoleWolf: 1, RoleSeer: 1, RoleWitch: 1, RoleVillager: 2},
		6: {RoleWolf: 2, RoleSeer: 1, RoleWitch: 1, RoleVillager: 2},
		7: {RoleWolf: 2, RoleSeer: 1, RoleWitch: 1, RoleHunter: 1, RoleVillager: 2},
		8: {RoleWolf: 3, RoleSeer: 1, RoleWitch: 1, RoleVillager: 3},
		9: {RoleWolf: 3, RoleSeer: 1, RoleWitch: 1, RoleHunter: 1, RoleVillager: 3},
	}
	for seats, counts := range want {
		roles, err := RolesForSeats(seats)
		if err != nil || len(roles) != seats {
			t.Fatalf("%d 人局配置失败: %v", seats, err)
		}
		got := map[Role]int{}
		for _, role := range roles {
			got[role]++
		}
		if len(got) != len(counts) {
			t.Fatalf("%d 人局角色种类期望 %d 种，实际 %d 种：%v", seats, len(counts), len(got), got)
		}
		for role, count := range counts {
			if got[role] != count {
				t.Fatalf("%d 人局 %s 数量期望 %d 实际 %d", seats, role, count, got[role])
			}
		}
	}
	for _, bad := range []int{0, 3, 10} {
		if _, err := RolesForSeats(bad); err == nil {
			t.Fatalf("%d 人局应被拒绝", bad)
		}
	}
}

func TestDealDeterministic(t *testing.T) {
	roles, _ := RolesForSeats(6)
	a, b, c := Deal(42, roles), Deal(42, roles), Deal(43, roles)
	for i := range a {
		if a[i] != b[i] {
			t.Fatalf("相同种子发牌不一致: %v vs %v", a, b)
		}
	}
	same := true
	for i := range a {
		if a[i] != c[i] {
			same = false
		}
	}
	if same {
		t.Fatal("不同种子发牌不应完全相同")
	}
}

func testState(t *testing.T, seats int, seed int64) *State {
	t.Helper()
	inputs := make([]SeatInput, 0, seats)
	for i := 0; i < seats; i++ {
		name := string(rune('A' + i))
		inputs = append(inputs, SeatInput{BotID: "b" + name, Name: name})
	}
	state, err := New(seed, inputs)
	if err != nil {
		t.Fatalf("开局失败: %v", err)
	}
	return state
}

func seatWithRole(t *testing.T, state *State, role Role) int {
	t.Helper()
	for _, p := range state.Seats {
		if p.Role == role {
			return p.Seat
		}
	}
	t.Fatalf("座位表没有身份 %s", role)
	return 0
}

func otherAliveSeat(state *State, exclude ...int) int {
	for _, seat := range state.AliveSeats() {
		skip := false
		for _, ex := range exclude {
			if seat == ex {
				skip = true
			}
		}
		if !skip {
			return seat
		}
	}
	return 0
}

func TestWolfSaveSeerFlow(t *testing.T) {
	state := testState(t, 6, 7)
	wolves := state.AliveRole(RoleWolf)
	victim := otherAliveSeat(state, wolves[0], wolves[1])
	if err := state.ApplyWolfProposal(wolves[0], victim); err != nil {
		t.Fatalf("狼人提议失败: %v", err)
	}
	if err := state.ApplyWolfProposal(wolves[1], 0); err != nil {
		t.Fatalf("第二位狼人跳过失败: %v", err)
	}
	if state.NextWolfActor() != 0 || state.WolfTarget != victim {
		t.Fatalf("狼人行动结束状态不符: next=%d target=%d", state.NextWolfActor(), state.WolfTarget)
	}
	state.Phase = PhaseNightSeer
	seer := state.SeerSeat()
	target := otherAliveSeat(state, seer)
	if err := state.ApplySeerCheck(seer, target); err != nil {
		t.Fatalf("预言家查验失败: %v", err)
	}
	if err := state.ApplySeerCheck(seer, target); err == nil {
		t.Fatal("同一夜不应重复查验")
	}
	if len(state.SeerChecks) != 1 || state.SeerChecks[0].IsWolf != (state.Player(target).Role == RoleWolf) {
		t.Fatalf("查验记录不符: %+v", state.SeerChecks)
	}
	state.Phase = PhaseNightWitch
	witch := state.WitchSeat()
	if err := state.ApplyWitchAction(witch, "save", 0); err == nil && victim == witch {
		t.Fatal("女巫自救不应被允许")
	}
	if victim == witch {
		if err := state.ApplyWitchAction(witch, "pass", 0); err != nil {
			t.Fatal(err)
		}
	} else if err := state.ApplyWitchAction(witch, "save", 0); err != nil {
		t.Fatalf("女巫用解药失败: %v", err)
	}
	if err := state.ApplyWitchAction(witch, "poison", victim); err == nil {
		t.Fatal("同一夜不应在用药后再次行动")
	}
	outcome := state.ResolveNight()
	if victim == witch {
		if len(outcome.Deaths) != 1 || outcome.Deaths[0] != victim {
			t.Fatalf("未救的女巫应出局: %+v", outcome)
		}
	} else if len(outcome.Deaths) != 0 || !outcome.Saved || !state.IsAlive(victim) {
		t.Fatalf("解药救回后应为平安夜: %+v", outcome)
	}
}

func TestNightPoisonAndHunter(t *testing.T) {
	state := testState(t, 7, 11)
	hunter := seatWithRole(t, state, RoleHunter)
	wolves := state.AliveRole(RoleWolf)
	poisonTarget := otherAliveSeat(state, hunter, wolves[0], wolves[1])
	if err := state.ApplyWolfProposal(wolves[0], hunter); err != nil {
		t.Fatal(err)
	}
	if err := state.ApplyWolfProposal(wolves[1], 0); err != nil {
		t.Fatal(err)
	}
	state.Phase = PhaseNightWitch
	if err := state.ApplyWitchAction(state.WitchSeat(), "poison", poisonTarget); err != nil {
		t.Fatalf("女巫用毒失败: %v", err)
	}
	outcome := state.ResolveNight()
	if outcome.WolfKilled != hunter || outcome.Poisoned != poisonTarget || len(outcome.Deaths) != 2 {
		t.Fatalf("夜间结算不符: %+v", outcome)
	}
	if outcome.HunterSeat != hunter {
		t.Fatalf("被狼刀猎人应可开枪: %+v", outcome)
	}
	state.Phase = PhaseHunter
	shot := otherAliveSeat(state, hunter)
	if err := state.ApplyHunterShoot(hunter, shot); err != nil {
		t.Fatalf("猎人开枪失败: %v", err)
	}
	if state.IsAlive(shot) || state.HunterSeat != 0 {
		t.Fatal("猎人开枪后目标应出局")
	}

	state2 := testState(t, 7, 12)
	hunter2 := seatWithRole(t, state2, RoleHunter)
	state2.Phase = PhaseNightWitch
	if err := state2.ApplyWitchAction(state2.WitchSeat(), "poison", hunter2); err == nil && hunter2 == state2.WitchSeat() {
		t.Fatal("女巫不应毒自己")
	} else if err == nil {
		if res := state2.ResolveNight(); res.HunterSeat != 0 {
			t.Fatalf("被毒猎人不应开枪: %+v", res)
		}
	}
}

func TestVoteTallyAndExileHunter(t *testing.T) {
	state := testState(t, 6, 21)
	state.Phase = PhaseVote
	alive := state.AliveSeats()
	targets := []int{3, 3, 4, 0, 4, 0}
	for i, voter := range alive {
		if err := state.ApplyVote(voter, targets[i]); err != nil {
			t.Fatalf("投票失败: %v", err)
		}
	}
	if state.NextVoter() != 0 {
		t.Fatal("投完票后不应还有投票者")
	}
	res := state.ResolveVotes()
	if !res.Tied || res.Exiled != 0 {
		t.Fatalf("平票应无人出局: %+v", res)
	}
	if len(state.LastTally) != 2 || state.LastTally[0].Count != 2 {
		t.Fatalf("计票排序不符: %+v", state.LastTally)
	}

	state2 := testState(t, 7, 22)
	hunter := seatWithRole(t, state2, RoleHunter)
	state2.Phase = PhaseVote
	alive2 := state2.AliveSeats()
	for _, voter := range alive2 {
		target := hunter
		if voter == hunter {
			target = otherAliveSeat(state2, hunter)
		}
		if err := state2.ApplyVote(voter, target); err != nil {
			t.Fatalf("投票失败: %v", err)
		}
	}
	res2 := state2.ResolveVotes()
	if res2.Exiled != hunter || res2.HunterSeat != hunter || state2.HunterAfter != "exile" {
		t.Fatalf("猎人被放逐应可开枪: %+v", res2)
	}
	if state2.CheckWinner() == "good" {
		t.Fatal("狼人尚在时不应好人获胜")
	}
}

func TestWinnerConditions(t *testing.T) {
	state := testState(t, 6, 1)
	// 杀光所有狼人 → 好人胜。
	for i := range state.Seats {
		if state.Seats[i].Role == RoleWolf {
			state.Seats[i].Alive = false
		}
	}
	if got := state.CheckWinner(); got != "good" {
		t.Fatalf("狼人全出局应好人胜，实际 %q", got)
	}
	// 狼人数 ≥ 其余存活人数 → 狼人胜。
	state2 := testState(t, 6, 2)
	aliveGood := 0
	for i := range state2.Seats {
		p := &state2.Seats[i]
		if p.Role == RoleWolf {
			continue
		}
		if aliveGood >= 2 {
			p.Alive = false
			continue
		}
		aliveGood++
	}
	if got := state2.CheckWinner(); got != "wolves" {
		t.Fatalf("狼人达到人数优势应获胜，实际 %q", got)
	}
}
