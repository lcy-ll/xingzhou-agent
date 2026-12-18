// 电脑与浏览器操控工具层：向大模型暴露 desktop_inspect / desktop_screenshot / desktop_action / browser_control 四个高内聚工具。
package live

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"xingzhou-agent/native/engine-go/internal/computer"
	"xingzhou-agent/native/engine-go/internal/model"
	"xingzhou-agent/native/engine-go/internal/task"
)

func desktopInspectTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "desktop_inspect",
			Description: "只读巡检 macOS 桌面：列出当前打开的可见应用窗口，并扫描前台或指定应用的无障碍控件树（返回带 [1][2][3] 编号与中心坐标的可交互按钮/输入框列表，供 desktop_action 按 elementId 精准操作）。视觉模型可传 annotateScreenshot=true 同时拿到带编号红框的 Set-of-Mark 截图。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"app":                map[string]string{"type": "string", "description": "可选目标应用名或 BundleID（如 Safari、WeChat、Finder）；留空则扫描当前前台应用"},
					"maxElements":        map[string]any{"type": "integer", "description": "最多提取的可交互控件数量（默认 80，上限 200）"},
					"annotateScreenshot": map[string]any{"type": "boolean", "description": "是否同时附带带编号边框的 Set-of-Mark 截图（仅视觉模型有效）"},
				},
				"additionalProperties": false,
			},
		},
	}
}

func desktopScreenshotTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "desktop_screenshot",
			Description: "截取当前 macOS 指定应用窗口或全屏画面，并以图片送入视觉模型查看；默认自动叠加 Set-of-Mark 控件编号框（[1][2]...），可直接配合 desktop_action 的 elementId 精准点击。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"app":        map[string]string{"type": "string", "description": "可选目标应用名；留空则截取前台窗口或全屏"},
					"fullScreen": map[string]any{"type": "boolean", "description": "是否截取整个主屏幕（默认 false，优先只截目标窗口更清晰省 Token）"},
					"annotate":   map[string]any{"type": "boolean", "description": "是否叠加无障碍控件编号框（默认 true）"},
				},
				"additionalProperties": false,
			},
		},
	}
}

func desktopActionTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "desktop_action",
			Description: "操控 macOS 桌面应用：支持切换/启动应用、点击/双击/右键、移动、拖拽、滚轮滚动、稳定中文/多行输入与组合快捷键。优先传 desktop_inspect 返回的 elementId 以保证 100% 点准；自绘区域再兜底传逻辑坐标 (x, y)。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"action":      map[string]any{"type": "string", "enum": []string{"focus_app", "click", "double_click", "right_click", "move", "drag", "scroll", "type", "hotkey", "wait"}, "description": "要执行的桌面动作"},
					"app":         map[string]string{"type": "string", "description": "目标应用名称或 BundleID（focus_app 必填；其他动作可选用于先激活该应用）"},
					"elementId":   map[string]any{"type": "integer", "description": "来自 desktop_inspect / 标号截图的控件编号（优先使用）"},
					"toElementId": map[string]any{"type": "integer", "description": "drag 动作的终点控件编号"},
					"x":           map[string]any{"type": "integer", "description": "兜底逻辑横坐标（pt）"},
					"y":           map[string]any{"type": "integer", "description": "兜底逻辑纵坐标（pt）"},
					"toX":         map[string]any{"type": "integer", "description": "drag 终点逻辑横坐标"},
					"toY":         map[string]any{"type": "integer", "description": "drag 终点逻辑纵坐标"},
					"text":        map[string]string{"type": "string", "description": "type 动作要输入的文本（原生支持中文与换行）"},
					"clearFirst":  map[string]any{"type": "boolean", "description": "type 前是否先 ⌘A 全选清空输入框"},
					"pressEnter":  map[string]any{"type": "boolean", "description": "type 输入完成后是否自动按回车"},
					"keys":        map[string]any{"type": "array", "items": map[string]string{"type": "string"}, "description": "hotkey 组合键，例如 [\"cmd\", \"space\"]、[\"cmd\", \"c\"]、[\"enter\"]"},
					"deltaX":      map[string]any{"type": "integer", "description": "scroll 水平像素偏移"},
					"deltaY":      map[string]any{"type": "integer", "description": "scroll 垂直像素偏移（负值向下滚，正值向上滚，默认 -300）"},
					"waitMs":      map[string]any{"type": "integer", "description": "wait 等待毫秒数（100-10000）"},
				},
				"required":             []string{"action"},
				"additionalProperties": false,
			},
		},
	}
}

func browserControlTool() model.Tool {
	return model.Tool{
		Type: "function",
		Function: model.ToolDefinition{
			Name:        "browser_control",
			Description: "通过本机 Chrome DevTools Protocol（CDP）高速语义操控浏览器（网页任务优先于桌面截图点击）。支持自动连接已开远程调试的 Chrome（9222）或自动拉起受管 Chrome；snapshot 会给页面可见按钮/链接/输入框标号 [1][2]...，可直接用 ref 执行 click/fill。",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"action":   map[string]any{"type": "string", "enum": []string{"open", "tabs", "navigate", "back", "reload", "snapshot", "click", "fill", "press", "eval", "screenshot"}, "description": "浏览器动作"},
					"url":      map[string]string{"type": "string", "description": "open / navigate 目标网址"},
					"tabId":    map[string]string{"type": "string", "description": "可选指定标签页 ID（默认首个活跃标签）"},
					"ref":      map[string]any{"type": "integer", "description": "来自 snapshot 的元素编号（click/fill 优先使用）"},
					"selector": map[string]string{"type": "string", "description": "兜底 CSS 选择器"},
					"text":     map[string]string{"type": "string", "description": "fill 填充的文本内容"},
					"submit":   map[string]any{"type": "boolean", "description": "fill 后是否自动提交/按回车"},
					"key":      map[string]string{"type": "string", "description": "press 按键名（如 Enter、Escape、Tab）"},
					"script":   map[string]string{"type": "string", "description": "eval 执行的 JavaScript 表达式"},
					"port":     map[string]any{"type": "integer", "description": "可选指定本机 CDP 调试端口"},
				},
				"required":             []string{"action"},
				"additionalProperties": false,
			},
		},
	}
}

// computerSnapshotStore 返回当前运行时的会话级快照存储，缺省回落到进程默认存储。
func computerSnapshotStore(rt *invokeRuntime) *computer.SnapshotStore {
	if rt != nil && rt.snapshots != nil {
		return rt.snapshots
	}
	return computer.DefaultSnapshots
}

// previewClip 控制实时预览状态里的说明文字长度，避免浮窗过长。
func previewClip(s string) string {
	return clipRunes(strings.TrimSpace(s), 120)
}

// capturePreviewShot 在动作完成后尽力截取一张界面缩略图推送至前端「操作电脑」浮窗；失败时只更新状态文案。
func capturePreviewShot(ctx context.Context, appName, action, detail string, policy computer.Policy) {
	if err := ctx.Err(); err != nil {
		return
	}
	// 使用独立快照存储，避免预览截屏覆盖模型用于 elementId 操作的会话快照。
	shot, err := computer.CaptureScreenshotWithStore(ctx, &computer.SnapshotStore{}, appName, false, false, policy)
	if err == nil && len(shot.PNGBytes) > 0 {
		app := shot.AppName
		if app == "" {
			app = appName
		}
		computer.SetPreview(app, action, previewClip(detail), shot.PNGBytes)
		return
	}
	computer.UpdatePreviewMeta(appName, action, previewClip(detail))
}

func (r *Runner) runDesktopInspect(ctx context.Context, rawArgs string, rt *invokeRuntime) (any, *injectedImage, error) {
	var args struct {
		App                string `json:"app"`
		MaxElements        int    `json:"maxElements"`
		AnnotateScreenshot bool   `json:"annotateScreenshot"`
	}
	if strings.TrimSpace(rawArgs) != "" {
		if err := json.Unmarshal([]byte(rawArgs), &args); err != nil {
			return nil, nil, errors.New("desktop_inspect 参数无效")
		}
	}
	policy := computer.Policy{BlockedApps: rt.blockedApps}
	store := computerSnapshotStore(rt)
	res, err := computer.InspectWithStore(store, args.App, args.MaxElements, policy)
	if err != nil {
		return nil, nil, err
	}
	var img *injectedImage
	var previewPNG []byte
	if args.AnnotateScreenshot && rt.selected.SupportsImage && res.Permissions.ScreenRecording {
		if shot, sErr := computer.CaptureScreenshotWithStore(ctx, store, res.TargetApp, false, true, policy); sErr == nil && len(shot.PNGBytes) > 0 {
			previewPNG = shot.PNGBytes
			img = &injectedImage{
				Path:      fmt.Sprintf("desktop:%s (标注 %d 个控件)", shot.AppName, shot.ElementCount),
				MediaType: "image/png",
				DataURL:   "data:image/png;base64," + base64.StdEncoding.EncodeToString(shot.PNGBytes),
			}
		}
	}
	detail := fmt.Sprintf("巡检 %s（%d 个控件）", res.TargetApp, len(res.Elements))
	if len(previewPNG) > 0 {
		computer.SetPreview(res.TargetApp, "desktop_inspect", previewClip(detail), previewPNG)
	} else {
		computer.UpdatePreviewMeta(res.TargetApp, "desktop_inspect", previewClip(detail))
	}
	return res, img, nil
}

func (r *Runner) runDesktopScreenshot(ctx context.Context, rawArgs string, rt *invokeRuntime) (any, *injectedImage, error) {
	if !rt.selected.SupportsImage {
		return nil, nil, errors.New("当前模型不支持视觉图片输入，请改用 desktop_inspect 获取纯文本无障碍控件树，或切换到支持视觉的模型")
	}
	var args struct {
		App        string `json:"app"`
		FullScreen bool   `json:"fullScreen"`
		Annotate   *bool  `json:"annotate"`
	}
	if strings.TrimSpace(rawArgs) != "" {
		if err := json.Unmarshal([]byte(rawArgs), &args); err != nil {
			return nil, nil, errors.New("desktop_screenshot 参数无效")
		}
	}
	annotate := true
	if args.Annotate != nil {
		annotate = *args.Annotate
	}
	policy := computer.Policy{BlockedApps: rt.blockedApps}
	shot, err := computer.CaptureScreenshotWithStore(ctx, computerSnapshotStore(rt), args.App, args.FullScreen, annotate, policy)
	if err != nil {
		return nil, nil, err
	}
	label := "桌面全屏"
	if shot.AppName != "" && !args.FullScreen {
		label = "窗口:" + shot.AppName
	}
	if shot.Annotated {
		label += fmt.Sprintf("（含 %d 个编号控件）", shot.ElementCount)
	}
	img := &injectedImage{
		Path:      label,
		MediaType: "image/png",
		DataURL:   "data:image/png;base64," + base64.StdEncoding.EncodeToString(shot.PNGBytes),
	}
	computer.SetPreview(shot.AppName, "desktop_screenshot", previewClip("截取 "+label), shot.PNGBytes)
	return shot, img, nil
}

func (r *Runner) runDesktopAction(ctx context.Context, rawArgs string, rt *invokeRuntime, emit func(task.Update)) (any, error) {
	var args computer.ActionInput
	if err := json.Unmarshal([]byte(rawArgs), &args); err != nil {
		return nil, errors.New("desktop_action 参数无效")
	}
	emit(task.Update{Activity: &task.Activity{
		Phase:  "tool",
		Label:  "正在操控桌面",
		Tool:   "desktop_action",
		Detail: args.Action,
	}})
	policy := computer.Policy{BlockedApps: rt.blockedApps}
	computer.UpdatePreviewMeta(args.App, "desktop_action", previewClip(args.Action))
	res, err := computer.ExecuteActionWithStore(ctx, computerSnapshotStore(rt), args, policy)
	if err != nil {
		computer.UpdatePreviewMeta(args.App, "desktop_action", previewClip("操作失败："+err.Error()))
		return nil, err
	}
	if strings.EqualFold(strings.TrimSpace(args.Action), "wait") {
		computer.UpdatePreviewMeta(res.App, "desktop_action", previewClip(res.Detail))
		return res, nil
	}
	capturePreviewShot(ctx, res.App, "desktop_action", res.Detail, policy)
	return res, nil
}

func (r *Runner) runBrowserControl(ctx context.Context, rawArgs string, rt *invokeRuntime, emit func(task.Update)) (any, *injectedImage, error) {
	var args computer.BrowserInput
	if err := json.Unmarshal([]byte(rawArgs), &args); err != nil {
		return nil, nil, errors.New("browser_control 参数无效")
	}
	if strings.EqualFold(strings.TrimSpace(args.Action), "eval") && (rt == nil || !rt.browserEvalEnabled) {
		return nil, nil, errors.New("未启用浏览器脚本执行（eval），请在「设置 → 智能体 → 电脑操控」中开启")
	}
	emit(task.Update{Activity: &task.Activity{
		Phase:  "tool",
		Label:  "正在操控浏览器",
		Tool:   "browser_control",
		Detail: args.Action,
	}})
	computer.UpdatePreviewMeta("浏览器", "browser_control", previewClip("执行 "+args.Action))
	res, err := computer.ExecuteBrowser(ctx, r.profile, args)
	if err != nil {
		computer.UpdatePreviewMeta("浏览器", "browser_control", previewClip("操作失败："+err.Error()))
		return nil, nil, err
	}
	var img *injectedImage
	if len(res.PNGBytes) > 0 && rt.selected.SupportsImage {
		img = &injectedImage{
			Path:      "browser:" + res.URL,
			MediaType: "image/png",
			DataURL:   "data:image/png;base64," + base64.StdEncoding.EncodeToString(res.PNGBytes),
		}
	}
	detail := strings.TrimSpace(res.Detail)
	if res.Title != "" {
		detail = res.Title + " · " + detail
	}
	if res.URL != "" && !strings.Contains(detail, res.URL) {
		detail = strings.TrimSpace(detail + " · " + res.URL)
	}
	switch {
	case len(res.PNGBytes) > 0:
		computer.SetPreview("浏览器", "browser_control", previewClip(detail), res.PNGBytes)
	case res.Port > 0 && ctx.Err() == nil:
		// 非截图动作后补一张网页画面供用户实时查看；失败则只保留状态文案。
		if shot, sErr := computer.ExecuteBrowser(ctx, r.profile, computer.BrowserInput{Action: "screenshot", Port: res.Port, TabID: res.TabID}); sErr == nil && len(shot.PNGBytes) > 0 {
			shotDetail := detail
			if shot.Title != "" && !strings.Contains(shotDetail, shot.Title) {
				shotDetail = shot.Title + " · " + shotDetail
			}
			computer.SetPreview("浏览器", "browser_control", previewClip(shotDetail), shot.PNGBytes)
		} else {
			computer.UpdatePreviewMeta("浏览器", "browser_control", previewClip(detail))
		}
	default:
		computer.UpdatePreviewMeta("浏览器", "browser_control", previewClip(detail))
	}
	return res, img, nil
}
