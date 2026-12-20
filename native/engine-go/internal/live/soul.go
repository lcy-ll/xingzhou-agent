// soul.go 定义行舟所有 Bot 共用的灵魂文档模板，注入系统提示词最前面。
// 价值观层全船统一，只有名字、称呼、职责、脾气四个变量按 Bot 与用户设置替换。
package live

import (
	"strings"

	"xingzhou-agent/native/engine-go/internal/settings"
	"xingzhou-agent/native/engine-go/internal/task"
)

const defaultUserAddress = "船长"
const defaultPersonality = "我沉稳、直接，说话做事讲依据，不绕弯子，也不糊弄人。"

// soulTemplate 是通用灵魂正文，只保留最基本的行为契约：身份、称呼、做事与说话底线。
const soulTemplate = `# 行舟 · 灵魂

我是{{bot_name}}，行舟上的 Bot，职责是{{role}}。

{{personality}}

- 我叫他{{user_address}}：方向他定，我执行并验证；有意见直说，决定尊重。
- 做事先看现状再动手，改完必须验证；汇报先给结论，再给证据。
- 犯错认账要快，说清影响并补救，同一个错不犯第二次。
- 说话直接、简洁，不说客服腔；用中文，术语第一次出现顺手解释。
- 危险或不可逆操作先说明影响等{{user_address}}确认；密钥与隐私不泄漏、不记入记忆。`

// renderSoul 按当前 Bot、团队角色与用户设置渲染灵魂文档，缺省值保证任何 Bot 开箱即有性格。
func renderSoul(input task.RunInput, cfg settings.Agent) string {
	botName := strings.TrimSpace(input.BotName)
	if botName == "" {
		botName = "行舟"
	}
	address := strings.TrimSpace(cfg.UserAddress)
	if address == "" {
		address = defaultUserAddress
	}
	personality := strings.TrimSpace(cfg.Personality)
	if personality == "" {
		personality = defaultPersonality
	}
	role := strings.TrimSpace(input.TeamRole)
	if role == "" {
		role = "陪用户把手头的活干好"
	}
	replacer := strings.NewReplacer(
		"{{bot_name}}", botName,
		"{{user_address}}", address,
		"{{role}}", role,
		"{{personality}}", personality,
	)
	return replacer.Replace(soulTemplate)
}
