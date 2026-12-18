// skills.go 根据用户最新请求的关键词按需注入视觉实现或根因排障专项规范，避免无关提示词膨胀。
package live

import (
	"strings"

	"xingzhou-agent/native/engine-go/internal/task"
)

// latestUserRequest 提取对话历史中最近一条用户消息并转为小写，用于意图关键词匹配。
func latestUserRequest(turns []task.Turn) string {
	for i := len(turns) - 1; i >= 0; i-- {
		if turns[i].Role == "user" {
			return strings.ToLower(strings.TrimSpace(turns[i].Text))
		}
	}
	return ""
}

// containsAnyKeyword 判断文本中是否包含任意一个候选关键词。
func containsAnyKeyword(text string, words ...string) bool {
	for _, word := range words {
		if strings.Contains(text, word) {
			return true
		}
	}
	return false
}

// buildAdaptiveSkillPlaybooks 按请求意图按需拼装视觉实现、根因排障与电脑操控专项指引。
func buildAdaptiveSkillPlaybooks(request string, supportsImage bool, access computerAccess) string {
	var b strings.Builder

	// 修组件或维护样式时沿用项目设计，只有明确的视觉需求才增加渲染指引。
	visualTarget := containsAnyKeyword(request, "html", "svg", "canvas", "网页", "页面", "界面", "海报", "插画", "动画", "图标", "样式", "landing page", "animation")
	visualWork := containsAnyKeyword(request, "创建", "制作", "设计", "绘制", "重做", "改版", "美化", "复刻", "截图", "遮挡", "对齐", "create ", "design ", "render ", "screenshot", "layout")
	if visualTarget && visualWork {
		b.WriteString("\n## 专项规范：视觉实现\n")
		b.WriteString("优先沿用项目的设计系统与组件。检查布局、比例、可读性、交互状态和窄屏表现。\n")
		if supportsImage {
			b.WriteString("视觉改动完成后，按用户要求用 preview_screenshot 核对实际渲染，修正看到的问题。\n")
		}
	}

	if containsAnyKeyword(request, "排查", "报错", "错误", "失败", "异常", "崩溃", "卡死", "重构", "审查", "bug", "review", "regression") {
		b.WriteString("\n## 专项规范：根因排障与审查\n")
		b.WriteString("用报错、测试结果或具体调用链核实根因。审查发现按影响排序，给出文件和行号、触发条件、影响及修复方向。\n")
	}

	if access.known && (access.readOnly || access.action || access.browser) &&
		containsAnyKeyword(request, "操控", "控制电脑", "打开软件", "打开应用", "点一下", "点击", "微信", "飞书", "钉钉", "safari", "chrome", "浏览器", "网页", "桌面", "截屏", "屏幕", "输入", "自动操作", "填表", "帮我点", "帮我打开", "操作电脑") {
		b.WriteString("\n## 专项规范：操控本机电脑与浏览器\n")
		b.WriteString("- 先判断复杂度：多步桌面应用或网页任务（打开应用、搜索、连续填写/点击）优先调用 `computer_use`，让内置电脑操控子 Agent 执行观察—操作—验证闭环并回传结果摘要；单步精准动作才直接调用桌面/浏览器工具。\n")
		if access.browser {
			b.WriteString("- 网页任务优先用 `browser_control`（`open`/`snapshot`/`click`/`fill`），比截图点坐标准且省 Token；优先用 snapshot 返回的 `ref` 定位。\n")
		}
		if access.action || access.readOnly {
			b.WriteString("- 操控原生 macOS 应用前先 `desktop_inspect`（视觉模型可带 `annotateScreenshot:true` 获取带编号红框的 Set-of-Mark 截图），优先传 `elementId` 点击或输入，不要盲猜像素坐标。\n")
		}
		b.WriteString("- 每次关键点击/输入/快捷键后重新观察确认界面变化；同一操作连续失败两次就停止重试并如实汇报障碍。\n")
		b.WriteString("- 遇到支付、转账、删除重要数据、向他人发送正式消息、输入密码或修改系统安全项前，停止并请用户确认，不要自行点确认。\n")
		b.WriteString("- 若缺少 macOS「辅助功能」或「屏幕录制」权限，明确引导用户在行舟「设置 → 智能体 → 电脑操控」或右下角预览浮窗中一键前往系统设置授权。\n")
	}
	return b.String()
}
