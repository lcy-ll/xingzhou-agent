package live

import (
	"strings"

	"xingzhou-agent/native/engine-go/internal/task"
)

var testOptOutKeywords = []string{
	"不需要任何测试",
	"不需要测试",
	"不要任何测试",
	"不要测试",
	"不用测试",
	"跳过测试",
	"无需测试",
	"免测试",
	"skip test",
	"no test",
	"without test",
}

// isTestOptOut 判断用户在最新指令中是否明确要求跳过测试/自检。
func isTestOptOut(turns []task.Turn) bool {
	for i := len(turns) - 1; i >= 0; i-- {
		if turns[i].Role != "user" {
			continue
		}
		lower := strings.ToLower(turns[i].Text)
		for _, kw := range testOptOutKeywords {
			if strings.Contains(lower, kw) {
				return true
			}
		}
		break
	}
	return false
}

func latestUserFocusText(turns []task.Turn) string {
	var parts []string
	count := 0
	for i := len(turns) - 1; i >= 0 && count < 2; i-- {
		if turns[i].Role == "user" && strings.TrimSpace(turns[i].Text) != "" {
			parts = append(parts, strings.ToLower(turns[i].Text))
			count++
		}
	}
	return strings.Join(parts, "\n")
}

func containsAnyKeyword(text string, keywords ...string) bool {
	for _, kw := range keywords {
		if strings.Contains(text, kw) {
			return true
		}
	}
	return false
}

// buildAdaptiveSkillPlaybooks 根据当前用户任务意图按需挂载专项高阶能力规范，
// 既让代码、视觉美术、数据分析、排障审查全面开花，又避免无关任务浪费上下文 token。
func buildAdaptiveSkillPlaybooks(turns []task.Turn, supportsImage, optOutTest bool) string {
	focus := latestUserFocusText(turns)
	if focus == "" {
		return ""
	}

	var b strings.Builder

	isVisualOrFrontend := containsAnyKeyword(focus,
		"html", "svg", "canvas", "css", "网页", "页面", "前端", "界面", "动画",
		"海报", "插画", "绘制", "画一", "游戏", "交互", "组件", "样式", "排版",
		"landing", "dashboard", "看板", "卡片", "视觉", "图标", "主题", "配色",
	)

	isDataOrReport := containsAnyKeyword(focus,
		"数据", "图表", "可视化", "分析", "报告", "汇报", "方案", "对比",
		"统计", "指标", "趋势", "架构设计", "总结", "sql", "csv", "excel", "chart",
	)

	isDebugOrReview := containsAnyKeyword(focus,
		"bug", "报错", "错误", "失败", "崩溃", "异常", "排查", "定位",
		"卡住", "卡死", "很慢", "优化", "性能", "审查", "review", "重构", "为什么",
	)

	if isVisualOrFrontend {
		b.WriteString("\n## 专项规范：视觉美学、前端界面与 2D SVG/Canvas 创作\n")
		b.WriteString("1. **先立鲜明美术设定，拒绝平庸 Demo 感**：\n")
		b.WriteString("   - 严禁使用廉价的「纯亮蓝天 + 白底圆角盒 + 刺眼纯黑细线几何拼贴」。落笔前先确立统一的高级视觉主题与色彩板（例如：**落日余晖 Golden Hour 海岸绘本风**、复古画报编辑风、深邃暖调暗色玻璃态、柔和纸感故事书风）。\n")
		b.WriteString("   - 善用多层线性/径向渐变、暖色同心太阳/光源光晕、环境反光与接触阴影营造沉浸式氛围，全画面主色、辅色、点缀色严格协调。\n")
		b.WriteString("2. **海报/杂志级排版与克制悬浮交互**：\n")
		b.WriteString("   - 标题与正文拉开层次：人文/创意主题优先使用富有质感的衬线展示字体栈（如 `'Songti SC', 'STSong', 'Noto Serif SC', 'Playfair Display', Georgia, serif`），搭配精致的小字眉标/编号/环境题注（大字距 `letter-spacing`）与等宽数字 `font-variant-numeric: tabular-nums`。\n")
		b.WriteString("   - 页面铺满视口舞台（`100vw / 100vh` 或精致画幅），控制条采用小巧克制的半透明毛玻璃悬浮胶囊（如暂停/播放、无级或档位调速、声音/车铃/昼夜切换等趣味微交互及快捷键提示），绝不用笨重大白框抢夺主体视觉。\n")
		b.WriteString("3. **SVG / Canvas 插画比例、骨骼坐标与物理动效铁律**：\n")
		b.WriteString("   - **前/中/远三层景深构图**：远景（渐变天际、光晕、远山/灯塔/帆船、慢速视差云与飞鸟）、中景（核心角色与载具 + 地面柔和投影）、前景（木栈道/路面肌理、近景剪影野草或栏杆快速视差）。\n")
		b.WriteString("   - **局部坐标系与解剖比例锚定**：所有角色部件与机械结构必须用 `<g transform=\"translate(x,y)\">` 建立清晰的局部锚点！严格校核解剖与机械比例（头身比自然、喙/嘴长度与颈部曲线协调而绝不夸张遮挡全身、车架三角几何闭合、轮轴圆心与曲柄踏板半径匹配、手/翼自然搭握车把）。\n")
		b.WriteString("   - **统一绘本笔触与体积感**：统一采用深暖棕或深石板色圆角描边（如 `#2B211A` 或 `#1E293B`，`stroke-linecap=\"round\" stroke-linejoin=\"round\"`）替代生硬纯黑，叠加高光弧线与腹部/背光暗面塑造立体感。\n")
		b.WriteString("   - **严谨运动学与二次动作**：用单一主相位驱动 `requestAnimationFrame`（对帧间隔 `dt` 限幅防切后台跳变）：腿部踩踏使用双骨骼反向运动学（2-bone IK）保证脚掌锁死踏板且膝盖朝向自然；车轮转速与地面滚动线速度严格满足 `ω = v / R` 不打滑；叠加身体二倍频起伏、围巾/羽毛/喉囊相位延迟飘动与水面波光。\n")
		if supportsImage {
			b.WriteString("4. **视觉成品必须看图打磨，禁止盲交**：在思考阶段算准坐标、比例与配色后，先用 `write_file` 写出完整可运行版本，随后必须调用 `preview_screenshot` 查看真实渲染画面，逐项核对用户需求与画面品质（光照氛围、视觉层次、材质细节、主体比例、文字/遮挡、内容完整度）。若画面过暗、单调、主体像占位方块、场景空洞或明显缺项，继续修改并重新截图；简单页至少核验 1 次，复杂插画/三维/动画场景通常需要 2–4 轮打磨后才交付。用户说「不需要测试」只跳过测试套件，不跳过这一步。\n")
		} else {
			b.WriteString("4. **一步到位直出成品**：当前模型不支持读图，在思考阶段算准坐标、比例与配色后，**单次 `write_file` 直接写出完整、精致、零依赖的高完成度文件**，并在交付时说明未做视觉截图检查。\n")
		}
	}

	if isDataOrReport {
		b.WriteString("\n## 专项规范：数据分析、可视化与高密度技术写作\n")
		b.WriteString("- **结论先行（金字塔结构）**：第一段直接给出核心判断与量化结论，随后用清晰的 Markdown 表格、对比矩阵或要点分块展开证据、权衡（Trade-offs）与可执行下一步，拒绝套话铺垫。\n")
		b.WriteString("- **出版级图表设计**：制作数据图表时突出核心趋势色与基准线，关键极值直接标数，保证暗色/亮色背景高对比度可读性，杜绝图例拥挤与坐标轴文字截断。\n")
	}

	if isDebugOrReview {
		b.WriteString("\n## 专项规范：根因排障、性能优化与代码审查\n")
		b.WriteString("- **假设驱动根因定位**：先通过并行 `grep_search` / `read_file` 追踪真实数据流与调用链，区分「表象报错」与「底层根因」，做最小外科手术式修复，严禁用吞异常或硬编码延时掩盖问题。\n")
		b.WriteString("- **高信噪比代码审查**：审查或分析问题时按严重度排序（P0 崩溃/并发竞态/数据丢失/安全漏洞 → P1 逻辑错误/边界遗漏 → P2 性能与可维护性），每条指出精确路径与行号并给出具体改法，不拿无关格式凑数。\n")
	}

	return b.String()
}
