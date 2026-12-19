// Package werewolf 实现群聊 AI 狼人杀的确定性规则内核：角色配置、发牌、夜间行动、白天发言与投票、胜负判定。
// 所有状态迁移都是确定性规则，模型只负责在合法动作中选择，裁判结果由本包计算并可单测复现。
package werewolf

import (
	"fmt"
	"math/rand"
	"sort"
)

// Role 表示玩家身份。
type Role string

const (
	RoleWolf     Role = "wolf"
	RoleSeer     Role = "seer"
	RoleWitch    Role = "witch"
	RoleHunter   Role = "hunter"
	RoleVillager Role = "villager"
)

// Label 返回身份的中文名称。
func (r Role) Label() string {
	switch r {
	case RoleWolf:
		return "狼人"
	case RoleSeer:
		return "预言家"
	case RoleWitch:
		return "女巫"
	case RoleHunter:
		return "猎人"
	case RoleVillager:
		return "平民"
	default:
		return string(r)
	}
}

// Team 返回身份所属阵营："wolves" 或 "good"。
func (r Role) Team() string {
	if r == RoleWolf {
		return "wolves"
	}
	return "good"
}

// Phase 表示当前等待行动的阶段；天亮的公布、放逐结算等同步步骤在推进循环中直接完成，不单独占阶段。
type Phase string

const (
	PhaseNightWolves Phase = "night_wolves"
	PhaseNightSeer   Phase = "night_seer"
	PhaseNightWitch  Phase = "night_witch"
	PhaseSpeech      Phase = "speech"
	PhaseVote        Phase = "vote"
	PhaseHunter      Phase = "hunter"
	PhaseEnd         Phase = "end"
)

const (
	// MinSeats 与 MaxSeats 是标准角色表覆盖的座位数范围。
	MinSeats = 4
	MaxSeats = 9
)

// RolesForSeats 返回按总座位数自动配置的标准角色表（单一数据源，前端只展示不重复维护）。
// 4 人：1 狼 + 预言家 + 2 平民；5 人：加女巫；6 人：2 狼 + 预言家 + 女巫 + 2 平民；
// 7 人：加猎人；8 人：2 狼 + 预言家 + 女巫 + 猎人 + 3 平民；9 人：3 狼 + 预言家 + 女巫 + 猎人 + 3 平民。
func RolesForSeats(seats int) ([]Role, error) {
	var wolves, seers, witches, hunters, villagers int
	switch seats {
	case 4:
		wolves, seers, witches, hunters, villagers = 1, 1, 0, 0, 2
	case 5:
		wolves, seers, witches, hunters, villagers = 1, 1, 1, 0, 2
	case 6:
		wolves, seers, witches, hunters, villagers = 2, 1, 1, 0, 2
	case 7:
		wolves, seers, witches, hunters, villagers = 2, 1, 1, 1, 2
	case 8:
		wolves, seers, witches, hunters, villagers = 2, 1, 1, 1, 3
	case 9:
		wolves, seers, witches, hunters, villagers = 3, 1, 1, 1, 3
	default:
		return nil, fmt.Errorf("狼人杀仅支持 %d 至 %d 人的对局，当前为 %d 人。", MinSeats, MaxSeats, seats)
	}
	roles := make([]Role, 0, seats)
	for _, item := range []struct {
		role  Role
		count int
	}{
		{RoleWolf, wolves}, {RoleSeer, seers}, {RoleWitch, witches}, {RoleHunter, hunters}, {RoleVillager, villagers},
	} {
		for i := 0; i < item.count; i++ {
			roles = append(roles, item.role)
		}
	}
	return roles, nil
}

// Deal 使用带种子的随机数洗牌发牌，相同种子与角色列表得到相同结果，便于回放与测试复现。
func Deal(seed int64, roles []Role) []Role {
	dealt := append([]Role(nil), roles...)
	rng := rand.New(rand.NewSource(seed))
	for i := len(dealt) - 1; i > 0; i-- {
		j := rng.Intn(i + 1)
		dealt[i], dealt[j] = dealt[j], dealt[i]
	}
	return dealt
}

// SeatInput 是开局时一个座位的 Bot 信息。
type SeatInput struct {
	BotID string
	Name  string
}

// Player 是持久化的玩家状态。
type Player struct {
	Seat  int    `json:"seat"`
	BotID string `json:"botId"`
	Name  string `json:"name"`
	Role  Role   `json:"role"`
	Alive bool   `json:"alive"`
}

// Label 返回带座位号的称呼，例如「3 号 企鹅」。
func (p Player) Label() string {
	if p.Name == "" {
		return fmt.Sprintf("%d 号", p.Seat)
	}
	return fmt.Sprintf("%d 号 %s", p.Seat, p.Name)
}

// WolfProposal 记录某位狼人夜里提出的击杀目标（0 表示跳过）。
type WolfProposal struct {
	Seat   int `json:"seat"`
	Target int `json:"target"`
}

// SeerCheck 记录一次预言家查验结果。
type SeerCheck struct {
	Day    int  `json:"day"`
	Target int  `json:"target"`
	IsWolf bool `json:"isWolf"`
}

// Vote 记录一个投票（Target 为 0 表示弃票）。
type Vote struct {
	Seat   int `json:"seat"`
	Target int `json:"target"`
}

// VoteTally 是计票结果的一项，按票数降序、座位升序排列。
type VoteTally struct {
	Target int `json:"target"`
	Count  int `json:"count"`
}

// NightResult 是夜间结算的产物。
type NightResult struct {
	Deaths     []int `json:"deaths"`
	WolfKilled int   `json:"wolfKilled,omitempty"`
	Poisoned   int   `json:"poisoned,omitempty"`
	Saved      bool  `json:"saved,omitempty"`
	// HunterSeat 为夜里出局且可以开枪的猎人座位；被毒杀的猎人不能开枪。
	HunterSeat int `json:"hunterSeat,omitempty"`
}

// VoteResult 是投票结算的产物。
type VoteResult struct {
	Tally      []VoteTally `json:"tally"`
	Exiled     int         `json:"exiled,omitempty"`
	Tied       bool        `json:"tied,omitempty"`
	HunterSeat int         `json:"hunterSeat,omitempty"`
}

// State 是一局狼人杀的完整规则状态，整体以 JSON 持久化。
type State struct {
	Day   int      `json:"day"` // 当前轮次（第 Day 夜 / 第 Day 天）
	Phase Phase    `json:"phase"`
	Seats []Player `json:"seats"`
	// 夜晚状态
	WolfProposals []WolfProposal `json:"wolfProposals,omitempty"`
	WolfTarget    int            `json:"wolfTarget,omitempty"`
	SeerChecks    []SeerCheck    `json:"seerChecks,omitempty"`
	SeerChecked   bool           `json:"seerChecked,omitempty"`
	Antidote      bool           `json:"antidote"` // 解药是否可用
	Poison        bool           `json:"poison"`   // 毒药是否可用
	Saved         bool           `json:"saved,omitempty"`
	PoisonTarget  int            `json:"poisonTarget,omitempty"`
	WitchActed    bool           `json:"witchActed,omitempty"`
	NightDeaths   []int          `json:"nightDeaths,omitempty"`
	// 白天状态
	SpeechOrder  []int       `json:"speechOrder,omitempty"`
	SpeakerIndex int         `json:"speakerIndex,omitempty"`
	Votes        []Vote      `json:"votes,omitempty"`
	LastTally    []VoteTally `json:"lastTally,omitempty"`
	Exiled       int         `json:"exiled,omitempty"`
	// 猎人待开枪（0 表示无）；HunterAfter 记录开枪后回到天亮发言还是放逐结算。
	HunterSeat  int    `json:"hunterSeat,omitempty"`
	HunterAfter string `json:"hunterAfter,omitempty"`
	Winner      string `json:"winner,omitempty"`
}

// New 按座位数与种子创建一局游戏并完成发牌，起始阶段为第 1 夜狼人行动。
func New(seed int64, seats []SeatInput) (*State, error) {
	roles, err := RolesForSeats(len(seats))
	if err != nil {
		return nil, err
	}
	dealt := Deal(seed, roles)
	state := &State{Day: 1, Phase: PhaseNightWolves, Antidote: true, Poison: true}
	for i, input := range seats {
		state.Seats = append(state.Seats, Player{Seat: i + 1, BotID: input.BotID, Name: input.Name, Role: dealt[i], Alive: true})
	}
	return state, nil
}

// Player 返回指定座位的玩家指针，找不到返回 nil。
func (s *State) Player(seat int) *Player {
	for i := range s.Seats {
		if s.Seats[i].Seat == seat {
			return &s.Seats[i]
		}
	}
	return nil
}

// NameOf 返回座位对应的称呼，座位不存在时返回「X 号」。
func (s *State) NameOf(seat int) string {
	if p := s.Player(seat); p != nil {
		return p.Label()
	}
	return fmt.Sprintf("%d 号", seat)
}

// AliveSeats 返回所有存活座位号（升序）。
func (s *State) AliveSeats() []int {
	seats := make([]int, 0, len(s.Seats))
	for _, p := range s.Seats {
		if p.Alive {
			seats = append(seats, p.Seat)
		}
	}
	sort.Ints(seats)
	return seats
}

// AliveRole 返回指定身份的存活座位号（升序）。
func (s *State) AliveRole(role Role) []int {
	seats := make([]int, 0, len(s.Seats))
	for _, p := range s.Seats {
		if p.Alive && p.Role == role {
			seats = append(seats, p.Seat)
		}
	}
	sort.Ints(seats)
	return seats
}

// IsAlive 判断指定座位是否存活且存在。
func (s *State) IsAlive(seat int) bool {
	p := s.Player(seat)
	return p != nil && p.Alive
}

// CheckWinner 返回当前胜负："good" 好人阵营胜（狼人全部出局）、"wolves" 狼人阵营胜（狼人数 ≥ 其余存活人数），未分胜负返回空串。
func (s *State) CheckWinner() string {
	wolves, good := 0, 0
	for _, p := range s.Seats {
		if !p.Alive {
			continue
		}
		if p.Role == RoleWolf {
			wolves++
		} else {
			good++
		}
	}
	if wolves == 0 {
		return "good"
	}
	if wolves >= good {
		return "wolves"
	}
	return ""
}

// NextWolfActor 返回下一位尚未提出击杀目标的存活狼人座位；所有存活狼人都已行动时返回 0。
func (s *State) NextWolfActor() int {
	wolves := s.AliveRole(RoleWolf)
	if len(s.WolfProposals) < len(wolves) {
		return wolves[len(s.WolfProposals)]
	}
	return 0
}

// ApplyWolfProposal 记录一位狼人的提议；target 为 0 表示跳过且不改变当前击杀目标。
// 后续狼人会看到前一位的提议，最终以最后一位非空提议为准（协商结果）。
func (s *State) ApplyWolfProposal(actor, target int) error {
	if s.Phase != PhaseNightWolves {
		return fmt.Errorf("当前阶段不能进行狼人行动")
	}
	if actor == 0 || actor != s.NextWolfActor() {
		return fmt.Errorf("尚未轮到该狼人行动")
	}
	if target != 0 {
		if !s.IsAlive(target) || target == actor {
			return fmt.Errorf("狼人不能击杀自己或已出局的玩家")
		}
		s.WolfTarget = target
	}
	s.WolfProposals = append(s.WolfProposals, WolfProposal{Seat: actor, Target: target})
	return nil
}

// SeerSeat 返回存活的预言家座位，没有返回 0。
func (s *State) SeerSeat() int {
	if seats := s.AliveRole(RoleSeer); len(seats) > 0 {
		return seats[0]
	}
	return 0
}

// ApplySeerCheck 记录预言家的查验；target 为 0 表示放弃查验。
func (s *State) ApplySeerCheck(actor, target int) error {
	if s.Phase != PhaseNightSeer {
		return fmt.Errorf("当前阶段不能进行预言家查验")
	}
	if s.SeerChecked || actor != s.SeerSeat() {
		return fmt.Errorf("预言家本轮已行动或身份不符")
	}
	if target != 0 {
		if actor == target || !s.IsAlive(target) {
			return fmt.Errorf("预言家不能查验自己或已出局的玩家")
		}
		checked := s.Player(target)
		s.SeerChecks = append(s.SeerChecks, SeerCheck{Day: s.Day, Target: target, IsWolf: checked.Role == RoleWolf})
	}
	s.SeerChecked = true
	return nil
}

// WitchSeat 返回存活的女巫座位，没有返回 0。
func (s *State) WitchSeat() int {
	if seats := s.AliveRole(RoleWitch); len(seats) > 0 {
		return seats[0]
	}
	return 0
}

// ApplyWitchAction 记录女巫本夜动作：save（解药救回狼刀目标）、poison（毒杀目标）或 pass（不用药），每夜只能选一种。
func (s *State) ApplyWitchAction(actor int, action string, target int) error {
	if s.Phase != PhaseNightWitch {
		return fmt.Errorf("当前阶段不能进行女巫行动")
	}
	if s.WitchActed || actor != s.WitchSeat() {
		return fmt.Errorf("女巫本轮已行动或身份不符")
	}
	switch action {
	case "save":
		if !s.Antidote || s.WolfTarget == 0 {
			return fmt.Errorf("没有可用的解药或今晚无人被刀")
		}
		if s.WolfTarget == actor {
			return fmt.Errorf("女巫不能自救")
		}
		s.Antidote = false
		s.Saved = true
	case "poison":
		if !s.Poison || target == 0 || target == actor || !s.IsAlive(target) {
			return fmt.Errorf("没有可用的毒药或目标不合法")
		}
		s.Poison = false
		s.PoisonTarget = target
	case "pass", "":
	default:
		return fmt.Errorf("不支持的女巫动作")
	}
	s.WitchActed = true
	return nil
}

// ResolveNight 结算夜晚行动：狼刀目标未被救则出局，毒药目标出局；记录死讯并返回可开枪的猎人座位。
// 只有被狼人刀死（且未被毒）的猎人才可在天亮后开枪，被毒杀的猎人不能开枪。
func (s *State) ResolveNight() NightResult {
	result := NightResult{Saved: s.Saved}
	dead := make(map[int]bool)
	poisoned := 0
	if s.PoisonTarget != 0 && s.IsAlive(s.PoisonTarget) {
		poisoned = s.PoisonTarget
		dead[poisoned] = true
		result.Poisoned = poisoned
	}
	if s.WolfTarget != 0 && !s.Saved && s.IsAlive(s.WolfTarget) {
		dead[s.WolfTarget] = true
		result.WolfKilled = s.WolfTarget
	}
	for seat := range dead {
		if p := s.Player(seat); p != nil && p.Alive {
			if p.Role == RoleHunter && seat == result.WolfKilled && seat != poisoned {
				result.HunterSeat = seat
			}
			p.Alive = false
			result.Deaths = append(result.Deaths, seat)
		}
	}
	sort.Ints(result.Deaths)
	s.NightDeaths = append([]int(nil), result.Deaths...)
	if result.HunterSeat != 0 {
		s.HunterSeat = result.HunterSeat
		s.HunterAfter = "dawn"
	}
	return result
}

// rotatedDayOrder 返回当天发言顺序：存活座位按座位号环形排列，起点随天数轮转，保证每天首位不同。
func rotatedDayOrder(seats []int, day int, total int) []int {
	if len(seats) == 0 || total <= 0 {
		return nil
	}
	start := (day - 1) % total
	order := make([]int, 0, len(seats))
	// 以座位号升序的存活玩家作为圆环，从 start 对应位置开始环形取。
	idx := 0
	for i, seat := range seats {
		if seat >= start+1 {
			idx = i
			break
		}
	}
	for i := 0; i < len(seats); i++ {
		order = append(order, seats[(idx+i)%len(seats)])
	}
	return order
}

// BeginDay 进入白天发言阶段：生成当天发言顺序并重置投票状态。
func (s *State) BeginDay() {
	s.Phase = PhaseSpeech
	s.SpeechOrder = rotatedDayOrder(s.AliveSeats(), s.Day, len(s.Seats))
	s.SpeakerIndex = 0
	s.Votes = nil
	s.LastTally = nil
	s.Exiled = 0
}

// CurrentSpeaker 返回当前轮到发言的座位；全部发言完毕返回 0。
func (s *State) CurrentSpeaker() int {
	if s.Phase != PhaseSpeech || s.SpeakerIndex >= len(s.SpeechOrder) {
		return 0
	}
	return s.SpeechOrder[s.SpeakerIndex]
}

// AdvanceSpeaker 把发言指针移到下一位。
func (s *State) AdvanceSpeaker() {
	if s.SpeakerIndex < len(s.SpeechOrder) {
		s.SpeakerIndex++
	}
}

// NextVoter 返回下一位尚未投票的存活座位（按座位号升序依次投票）；全部投完返回 0。
func (s *State) NextVoter() int {
	voters := s.AliveSeats()
	if len(s.Votes) < len(voters) {
		return voters[len(s.Votes)]
	}
	return 0
}

// ApplyVote 记录一张投票；target 为 0 表示弃票，不能投给自己或已出局玩家。
func (s *State) ApplyVote(voter, target int) error {
	if s.Phase != PhaseVote {
		return fmt.Errorf("当前阶段不能投票")
	}
	if voter == 0 || voter != s.NextVoter() {
		return fmt.Errorf("尚未轮到该玩家投票")
	}
	if target != 0 && (target == voter || !s.IsAlive(target)) {
		return fmt.Errorf("不能投给自己或已出局的玩家")
	}
	s.Votes = append(s.Votes, Vote{Seat: voter, Target: target})
	return nil
}

// ResolveVotes 结算投票：得票最高且唯一者被放逐并翻牌出局；平票或全部弃票则无人出局。
// 被放逐的猎人可开枪（HunterSeat 非 0），由调用方进入猎人阶段。
func (s *State) ResolveVotes() VoteResult {
	counts := make(map[int]int)
	for _, vote := range s.Votes {
		if vote.Target != 0 {
			counts[vote.Target]++
		}
	}
	tally := make([]VoteTally, 0, len(counts))
	maxCount, topCount := 0, 0
	for target, count := range counts {
		tally = append(tally, VoteTally{Target: target, Count: count})
		if count > maxCount {
			maxCount = count
			topCount = 1
		} else if count == maxCount {
			topCount++
		}
	}
	sort.Slice(tally, func(i, j int) bool {
		if tally[i].Count != tally[j].Count {
			return tally[i].Count > tally[j].Count
		}
		return tally[i].Target < tally[j].Target
	})
	s.LastTally = tally
	result := VoteResult{Tally: tally}
	if maxCount == 0 || topCount != 1 {
		result.Tied = maxCount > 0
		return result
	}
	exiled := tally[0].Target
	if p := s.Player(exiled); p != nil && p.Alive {
		p.Alive = false
		s.Exiled = exiled
		result.Exiled = exiled
		if p.Role == RoleHunter {
			s.HunterSeat = exiled
			s.HunterAfter = "exile"
			result.HunterSeat = exiled
		}
	}
	return result
}

// ApplyHunterShoot 记录猎人的开枪（target 为 0 表示放弃）；目标必须是除自己外的存活玩家。
func (s *State) ApplyHunterShoot(actor, target int) error {
	if s.Phase != PhaseHunter || actor == 0 || actor != s.HunterSeat {
		return fmt.Errorf("当前不在该猎人的开枪阶段")
	}
	if target != 0 {
		if target == actor || !s.IsAlive(target) {
			return fmt.Errorf("不能选择自己或已出局的玩家")
		}
		if p := s.Player(target); p != nil && p.Alive {
			p.Alive = false
		}
	}
	s.HunterSeat = 0
	return nil
}

// BeginNight 进入下一夜：天数加一并重置所有夜晚状态。
func (s *State) BeginNight() {
	s.Day++
	s.Phase = PhaseNightWolves
	s.WolfProposals = nil
	s.WolfTarget = 0
	s.SeerChecked = false
	s.Saved = false
	s.PoisonTarget = 0
	s.WitchActed = false
	s.NightDeaths = nil
	s.SpeechOrder = nil
	s.SpeakerIndex = 0
	s.Votes = nil
	s.LastTally = nil
	s.Exiled = 0
	s.HunterSeat = 0
	s.HunterAfter = ""
}
