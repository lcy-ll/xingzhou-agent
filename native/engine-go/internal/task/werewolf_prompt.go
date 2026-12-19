// 狼人杀提示词与回复协议：为单个 Bot 组装只包含其合法信息的提示词，并把模型回复解析为确定性动作。
package task

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"xingzhou-agent/native/engine-go/internal/game/werewolf"
)

type werewolfReply struct {
	Thought  string
	Action   string
	Target   int
	Speech   string
	Fallback bool
}

var werewolfFenceRe = regexp.MustCompile("(?s)```(?:werewolf|json)?\\s*(\\{.*?\\})\\s*```")

// parseWerewolfReply 解析模型回复中的 ```werewolf 代码块 JSON；发言阶段没写代码块时把整段清洗后当作台词。
func parseWerewolfReply(phase werewolf.Phase, raw string) werewolfReply {
	text := strings.TrimSpace(raw)
	if text == "" {
		return werewolfReply{Fallback: true}
	}
	for _, match := range werewolfFenceRe.FindAllStringSubmatch(text, -1) {
		if reply, ok := decodeWerewolfJSON(match[1]); ok {
			return reply
		}
	}
	if idx, end := strings.LastIndex(text, "{"), strings.LastIndex(text, "}"); idx >= 0 && end > idx {
		if reply, ok := decodeWerewolfJSON(text[idx : end+1]); ok {
			return reply
		}
	}
	if phase == werewolf.PhaseSpeech {
		cleaned := werewolfFenceRe.ReplaceAllString(text, "")
		cleaned = strings.ReplaceAll(cleaned, "`", "")
		cleaned = strings.TrimSpace(cleaned)
		if cleaned != "" {
			return werewolfReply{Action: "speak", Speech: cleaned, Fallback: true}
		}
	}
	return werewolfReply{Fallback: true}
}

// decodeWerewolfJSON 兼容数字或字符串座位号；动作、内心、台词全部为空时视为无效。
func decodeWerewolfJSON(raw string) (werewolfReply, bool) {
	var payload struct {
		Thought string `json:"thought"`
		Action  string `json:"action"`
		Target  any    `json:"target"`
		Speech  string `json:"speech"`
	}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		return werewolfReply{}, false
	}
	reply := werewolfReply{Thought: payload.Thought, Action: payload.Action, Speech: payload.Speech}
	switch v := payload.Target.(type) {
	case float64:
		reply.Target = int(v)
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(v)); err == nil {
			reply.Target = n
		}
	}
	if strings.TrimSpace(reply.Action) == "" && strings.TrimSpace(reply.Speech) == "" && strings.TrimSpace(reply.Thought) == "" {
		return werewolfReply{}, false
	}
	return reply, true
}

func werewolfTeamLabel(team string) string {
	if team == "wolves" {
		return "狼人"
	}
	return "好人"
}

func werewolfSeatsList(st *werewolf.State, exclude int) string {
	parts := make([]string, 0, len(st.Seats))
	for _, seat := range st.AliveSeats() {
		if seat == exclude {
			continue
		}
		parts = append(parts, st.NameOf(seat))
	}
	if len(parts) == 0 {
		return "（无）"
	}
	return strings.Join(parts, "、")
}

// publicLogText 拼装公开记录（只包含 Public 的行，按时间顺序并限制总长度），各玩家看到同一份口径。
func publicLogText(g *werewolfGame) string {
	lines := make([]string, 0, len(g.Lines))
	for _, line := range g.Lines {
		if !line.Public || line.Kind == "thought" {
			continue
		}
		switch line.Kind {
		case "speech":
			lines = append(lines, fmt.Sprintf("第 %d 天 · %s：%s", line.Day, line.Name, sanitizeWerewolfLog(line.Text)))
		case "vote":
			lines = append(lines, fmt.Sprintf("第 %d 天 · %s", line.Day, sanitizeWerewolfLog(line.Text)))
		default:
			lines = append(lines, sanitizeWerewolfLog(line.Text))
		}
	}
	if len(lines) == 0 {
		return "（暂无公开记录）"
	}
	total, start := 0, len(lines)
	for i := len(lines) - 1; i >= 0; i-- {
		size := len([]rune(lines[i])) + 1
		if total+size > werewolfLogBudget && start < len(lines) {
			break
		}
		total += size
		start = i
	}
	if start > 0 {
		return fmt.Sprintf("（更早的 %d 条公开记录从略）\n%s", start, strings.Join(lines[start:], "\n"))
	}
	return strings.Join(lines, "\n")
}

// sanitizeWerewolfLog 遮蔽发言中的代码围栏，避免把上一轮的 JSON 围栏带进新提示词造成格式混淆。
func sanitizeWerewolfLog(text string) string {
	return strings.ReplaceAll(text, "```", "'''")
}

// ownWerewolfThoughts 返回该座位最近两条内心独白，帮助 Bot 跨回合保持自己的推理脉络。
func ownWerewolfThoughts(g *werewolfGame, seat int) string {
	thoughts := make([]string, 0, 2)
	for i := len(g.Lines) - 1; i >= 0 && len(thoughts) < 2; i-- {
		line := g.Lines[i]
		if line.Kind == "thought" && line.Seat == seat {
			thoughts = append([]string{fmt.Sprintf("第 %d 天：%s", line.Day, line.Text)}, thoughts...)
		}
	}
	return strings.Join(thoughts, "\n")
}

// buildWerewolfPrompt 为当前回合的 Bot 组装提示词：身份与私有信息、公开记录、此前独白、当前阶段任务与输出格式。
func buildWerewolfPrompt(g *werewolfGame, seat int) string {
	st := &g.State
	player := st.Player(seat)
	if player == nil {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "你正在群聊「%s」里参加一局纯文字的 AI 狼人杀。\n", g.GroupName)
	fmt.Fprintf(&b, "你是 %s，身份是「%s」（%s阵营）。\n", player.Label(), player.Role.Label(), werewolfTeamLabel(player.Role.Team()))
	b.WriteString("规则：狼人每夜依次选择击杀目标（后一位可改选，最终以最后一位狼人的选择为准）；预言家每夜查验一名存活玩家；女巫有一瓶解药和一瓶毒药、每夜只能用一种，解药可救回当晚被狼人刀中的玩家（不能自救），毒药可毒杀一名存活玩家；猎人被狼人杀死或被投票放逐时可开枪带走一名存活玩家，被毒杀不能开枪。白天存活玩家按顺序发言后依次投票，得票最高且唯一者被放逐，平票或无人投票则无人出局。\n")
	b.WriteString("胜利条件：所有狼人出局则好人阵营获胜；狼人存活数 ≥ 其余存活玩家数则狼人阵营获胜。\n\n")
	fmt.Fprintf(&b, "本局玩家（共 %d 人）：", len(st.Seats))
	for i, p := range st.Seats {
		if i > 0 {
			b.WriteString("；")
		}
		status := "存活"
		if !p.Alive {
			status = "出局"
		}
		fmt.Fprintf(&b, "%d 号 %s（%s）", p.Seat, p.Name, status)
	}
	b.WriteString("。\n\n【只有你知道的私有信息】\n")
	writeWerewolfPrivateInfo(&b, st, player)
	b.WriteString("\n【公开记录】\n<public_log>\n")
	b.WriteString(publicLogText(g))
	b.WriteString("\n</public_log>\n")
	if own := ownWerewolfThoughts(g, seat); own != "" {
		b.WriteString("\n【你之前的内心想法】\n")
		b.WriteString(own)
		b.WriteString("\n")
	}
	b.WriteString("\n")
	writeWerewolfPhaseTask(&b, g, player)
	b.WriteString("\n输出要求：只回复一个 ```werewolf 代码块，里面是 JSON，不要在代码块外写任何文字。thought 字段写你此刻真实的内心推理（不超过 120 字，绝不公开）；动作必须使用上面列出的合法值，target 填座位号且不能选自己或已出局玩家。\n")
	b.WriteString("示例：")
	b.WriteString(werewolfOutputExample(st.Phase))
	b.WriteString("\n")
	return b.String()
}

func writeWerewolfPrivateInfo(b *strings.Builder, st *werewolf.State, player *werewolf.Player) {
	switch player.Role {
	case werewolf.RoleWolf:
		teammates := make([]string, 0)
		for _, p := range st.Seats {
			if p.Role == werewolf.RoleWolf && p.Seat != player.Seat {
				item := p.Label()
				if !p.Alive {
					item += "（已出局）"
				}
				teammates = append(teammates, item)
			}
		}
		if len(teammates) > 0 {
			fmt.Fprintf(b, "- 你的狼队友是：%s。\n", strings.Join(teammates, "、"))
		} else {
			b.WriteString("- 本局只有你一名狼人。\n")
		}
		if len(st.WolfProposals) > 0 {
			parts := make([]string, 0, len(st.WolfProposals))
			for _, proposal := range st.WolfProposals {
				if proposal.Target == 0 {
					parts = append(parts, fmt.Sprintf("%s 选择不改变目标", st.NameOf(proposal.Seat)))
				} else {
					parts = append(parts, fmt.Sprintf("%s 提议击杀 %s", st.NameOf(proposal.Seat), st.NameOf(proposal.Target)))
				}
			}
			target := "尚未确定"
			if st.WolfTarget != 0 {
				target = st.NameOf(st.WolfTarget)
			}
			fmt.Fprintf(b, "- 今晚狼人已提出的意见：%s；当前狼刀目标：%s。\n", strings.Join(parts, "；"), target)
		}
	case werewolf.RoleSeer:
		if len(st.SeerChecks) == 0 {
			b.WriteString("- 你还没有查验过任何人。\n")
		} else {
			for _, check := range st.SeerChecks {
				verdict := "好人"
				if check.IsWolf {
					verdict = "狼人"
				}
				fmt.Fprintf(b, "- 第 %d 夜查验 %s：%s。\n", check.Day, st.NameOf(check.Target), verdict)
			}
		}
	case werewolf.RoleWitch:
		fmt.Fprintf(b, "- 解药：%s；毒药：%s。\n", werewolfAvailable(st.Antidote), werewolfAvailable(st.Poison))
		if st.Phase == werewolf.PhaseNightWitch {
			if st.WolfTarget != 0 {
				fmt.Fprintf(b, "- 今晚狼人击杀的目标是 %s（%s）。\n", st.NameOf(st.WolfTarget), werewolfSeatStatus(st, st.WolfTarget))
			} else {
				b.WriteString("- 今晚狼人没有击杀任何人。\n")
			}
		}
	case werewolf.RoleHunter:
		b.WriteString("- 你是猎人：被狼人杀死或被投票放逐时可以开枪带走一名存活玩家；被毒杀不能开枪。\n")
	default:
		b.WriteString("- 你没有夜间视野，只能依靠公开记录推理。\n")
	}
}

func werewolfAvailable(ok bool) string {
	if ok {
		return "可用"
	}
	return "已用完"
}

func werewolfSeatStatus(st *werewolf.State, seat int) string {
	if p := st.Player(seat); p != nil {
		return p.Role.Label()
	}
	return ""
}

func writeWerewolfPhaseTask(b *strings.Builder, g *werewolfGame, player *werewolf.Player) {
	st := &g.State
	switch st.Phase {
	case werewolf.PhaseNightWolves:
		fmt.Fprintf(b, "现在是第 %d 夜 · 狼人行动，轮到 %s 做决定。可选 action：\n- kill：击杀一名存活玩家，target 从以下座位选：%s；\n- pass：不提出新目标（已有狼刀目标时视为同意，没有时视为空刀），target 填 0。\n请结合队友已提出的意见决定。", st.Day, player.Label(), werewolfSeatsList(st, player.Seat))
	case werewolf.PhaseNightSeer:
		fmt.Fprintf(b, "现在是第 %d 夜 · 预言家查验，轮到 %s。可选 action：\n- check：查验一名存活玩家，target 从以下座位选：%s；\n- pass：放弃查验，target 填 0。", st.Day, player.Label(), werewolfSeatsList(st, player.Seat))
	case werewolf.PhaseNightWitch:
		target := "（无）"
		if st.WolfTarget != 0 {
			target = st.NameOf(st.WolfTarget)
		}
		saveHint := "解药已用完"
		if st.Antidote && st.WolfTarget != 0 && st.WolfTarget != player.Seat {
			saveHint = "用解药救回 " + target
		} else if st.Antidote && st.WolfTarget != 0 {
			saveHint = "今晚被刀的是你自己，不能自救"
		} else if st.Antidote {
			saveHint = "今晚无人被刀，解药无法使用"
		}
		poisonHint := "毒药已用完"
		if st.Poison {
			poisonHint = "毒杀一名存活玩家（target 从 " + werewolfSeatsList(st, player.Seat) + " 中选）"
		}
		fmt.Fprintf(b, "现在是第 %d 夜 · 女巫行动，轮到 %s。今晚狼人击杀的目标：%s。可选 action：\n- save：%s（target 填 0）；\n- poison：%s；\n- pass：不用药（target 填 0）。每夜只能用一种。", st.Day, player.Label(), target, saveHint, poisonHint)
	case werewolf.PhaseSpeech:
		fmt.Fprintf(b, "现在是第 %d 天 · 白天发言，轮到 %s 发言。action 填 \"speak\"，target 填 0，在 speech 字段里写下你的公开台词：口语化、像真人狼人杀玩家说话（可以质疑、辩解、跳身份、报验人、拉票或带节奏），60–140 字、最多 4 句，不要写「分析如下」「综上所述」这类书面语，也不要在台词里提到你的内心独白。", st.Day, player.Label())
	case werewolf.PhaseVote:
		fmt.Fprintf(b, "现在是第 %d 天 · 投票放逐，轮到 %s 投票。可选 action：\n- vote：投给一名存活玩家，target 从以下座位选：%s；\n- abstain：弃票，target 填 0。\n结合刚才所有发言决定，也可以说明你怀疑谁。", st.Day, player.Label(), werewolfSeatsList(st, player.Seat))
	case werewolf.PhaseHunter:
		fmt.Fprintf(b, "现在是第 %d 天 · 猎人开枪，%s 是猎人，可以开枪带走一名存活玩家。可选 action：\n- shoot：target 从以下座位选：%s；\n- pass：放弃开枪，target 填 0。", st.Day, player.Label(), werewolfSeatsList(st, player.Seat))
	}
}

func werewolfOutputExample(phase werewolf.Phase) string {
	switch phase {
	case werewolf.PhaseNightWolves:
		return "```werewolf\n{\"thought\":\"…\",\"action\":\"kill\",\"target\":2,\"speech\":\"\"}\n```（也可以 action 为 \"pass\"、target 为 0）"
	case werewolf.PhaseNightSeer:
		return "```werewolf\n{\"thought\":\"…\",\"action\":\"check\",\"target\":4,\"speech\":\"\"}\n```（也可以 action 为 \"pass\"、target 为 0）"
	case werewolf.PhaseNightWitch:
		return "```werewolf\n{\"thought\":\"…\",\"action\":\"save\",\"target\":0,\"speech\":\"\"}\n```（也可以 action 为 \"poison\" 并填 target，或 \"pass\"、target 0）"
	case werewolf.PhaseVote:
		return "```werewolf\n{\"thought\":\"…\",\"action\":\"vote\",\"target\":2,\"speech\":\"\"}\n```（也可以 action 为 \"abstain\"、target 为 0）"
	case werewolf.PhaseHunter:
		return "```werewolf\n{\"thought\":\"…\",\"action\":\"shoot\",\"target\":2,\"speech\":\"\"}\n```（也可以 action 为 \"pass\"、target 为 0）"
	default:
		return "```werewolf\n{\"thought\":\"…\",\"action\":\"speak\",\"target\":0,\"speech\":\"你的公开发言\"}\n```"
	}
}
