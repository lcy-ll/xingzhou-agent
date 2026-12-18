//go:build darwin && cgo

// macOS 电脑操控 Go 封装：调用原生 Objective-C 桥接实现权限检测、窗口/控件巡检、标注截屏与高精度键鼠执行。
package computer

/*
#cgo CFLAGS: -x objective-c
#cgo LDFLAGS: -framework Cocoa -framework ApplicationServices -framework CoreGraphics -framework Foundation
#include <stdlib.h>
#include "darwin_bridge.h"
*/
import "C"

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unsafe"
)

// macOS 虚拟键码映射（覆盖常用功能键、方向键、字母与数字）。
var darwinKeyCodes = map[string]uint16{
	"a": 0x00, "s": 0x01, "d": 0x02, "f": 0x03, "h": 0x04, "g": 0x05, "z": 0x06, "x": 0x07,
	"c": 0x08, "v": 0x09, "b": 0x0B, "q": 0x0C, "w": 0x0D, "e": 0x0E, "r": 0x0F, "y": 0x10,
	"t": 0x11, "1": 0x12, "2": 0x13, "3": 0x14, "4": 0x15, "6": 0x16, "5": 0x17, "=": 0x18,
	"9": 0x19, "7": 0x1A, "-": 0x1B, "8": 0x1C, "0": 0x1D, "]": 0x1E, "o": 0x1F, "u": 0x20,
	"[": 0x21, "i": 0x22, "p": 0x23, "l": 0x25, "j": 0x26, "'": 0x27, "k": 0x28, ";": 0x29,
	"\\": 0x2A, ",": 0x2B, "/": 0x2C, "n": 0x2D, "m": 0x2E, ".": 0x2F, "`": 0x32,
	"enter": 0x24, "return": 0x24, "tab": 0x30, "space": 0x31,
	"backspace": 0x33, "delete": 0x33, "forwarddelete": 0x75,
	"esc": 0x35, "escape": 0x35,
	"left": 0x7B, "right": 0x7C, "down": 0x7D, "up": 0x7E,
	"home": 0x73, "end": 0x77, "pageup": 0x74, "pagedown": 0x79,
	"f1": 0x7A, "f2": 0x78, "f3": 0x63, "f4": 0x76, "f5": 0x60, "f6": 0x61,
	"f7": 0x62, "f8": 0x64, "f9": 0x65, "f10": 0x6D, "f11": 0x67, "f12": 0x6F,
}

const (
	flagShift   uint64 = 0x00020000 // kCGEventFlagMaskShift
	flagControl uint64 = 0x00040000 // kCGEventFlagMaskControl
	flagOption  uint64 = 0x00080000 // kCGEventFlagMaskAlternate
	flagCommand uint64 = 0x00100000 // kCGEventFlagMaskCommand
)

// CheckPermissions 返回当前 macOS 辅助功能与屏幕录制权限状态；prompt=true 时触发系统授权弹窗。
func CheckPermissions(prompt bool) Permissions {
	p := 0
	if prompt {
		p = 1
	}
	acc := C.xzCheckAccessibility(C.int(p)) != 0
	scr := C.xzCheckScreenRecording(C.int(p)) != 0
	var missing []string
	if !acc {
		missing = append(missing, "辅助功能（Accessibility）")
	}
	if !scr {
		missing = append(missing, "屏幕录制（Screen Recording）")
	}
	hint := "权限已就绪"
	if len(missing) > 0 {
		hint = "请在 macOS「系统设置 → 隐私与安全性」中勾选「行舟」的 " + strings.Join(missing, " 与 ") + " 权限。"
	}
	return Permissions{
		Supported:       true,
		Accessibility:   acc,
		ScreenRecording: scr,
		Hint:            hint,
	}
}

// OpenPermissionSettings 打开 macOS 系统设置对应的隐私授权面板（kind: "accessibility" | "screen"）。
func OpenPermissionSettings(kind string) error {
	target := "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
	if kind == "screen" || kind == "screenRecording" {
		target = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
	}
	return exec.Command("open", target).Run()
}

// ListWindows 列出当前屏幕所有可见应用窗口（含 PID、BundleID、标题与逻辑坐标）。
func ListWindows() ([]WindowInfo, error) {
	raw := C.xzListWindowsJSON()
	defer C.free(unsafe.Pointer(raw))
	var windows []WindowInfo
	if err := json.Unmarshal([]byte(C.GoString(raw)), &windows); err != nil {
		return nil, err
	}
	return windows, nil
}

// MainScreenSize 返回主显示器逻辑尺寸（单位 pt）。
func MainScreenSize() (int, int) {
	var w, h C.int
	C.xzMainScreenSize(&w, &h)
	return int(w), int(h)
}

// Inspect 扫描可见窗口与目标应用的无障碍控件树，并将结果写入默认快照存储（兼容旧调用）。
func Inspect(appName string, maxElements int, policy Policy) (InspectResult, error) {
	return InspectWithStore(DefaultSnapshots, appName, maxElements, policy)
}

// InspectWithStore 使用指定快照存储扫描可见窗口与目标应用的无障碍控件树，实现会话级快照隔离。
func InspectWithStore(store *SnapshotStore, appName string, maxElements int, policy Policy) (InspectResult, error) {
	if store == nil {
		store = DefaultSnapshots
	}
	perms := CheckPermissions(false)
	sw, sh := MainScreenSize()
	windows, err := ListWindows()
	if err != nil {
		return InspectResult{}, err
	}
	res := InspectResult{
		ScreenWidth: sw,
		ScreenHigh:  sh,
		Windows:     windows,
		Permissions: perms,
	}
	for i := range windows {
		if windows[i].Frontmost {
			res.FrontApp = windows[i].AppName
			break
		}
	}
	targetWin, err := selectTargetWindow(windows, appName)
	if err != nil {
		return InspectResult{}, err
	}
	if targetWin != nil {
		if err := policy.CheckAppAllowed(targetWin.AppName, targetWin.BundleID); err != nil {
			return InspectResult{}, err
		}
		res.TargetApp = targetWin.AppName
		res.TargetPID = targetWin.PID
		res.WindowID = targetWin.WindowID
		res.WindowBound = targetWin.Bounds

		if perms.Accessibility {
			if maxElements <= 0 {
				maxElements = 80
			}
			rawUI := C.xzInspectAppUIJSON(C.int(targetWin.PID), C.int(maxElements))
			defer C.free(unsafe.Pointer(rawUI))
			var elements []UIElement
			if uErr := json.Unmarshal([]byte(C.GoString(rawUI)), &elements); uErr == nil {
				res.Elements = elements
				res.SnapshotID = store.Put(
					targetWin.AppName, targetWin.BundleID, targetWin.PID, targetWin.WindowID, targetWin.Bounds, elements,
				)
			}
		}
	}

	var b strings.Builder
	fmt.Fprintf(&b, "屏幕逻辑尺寸：%dx%d，当前前台应用：%s\n", sw, sh, res.FrontApp)
	if !perms.Accessibility {
		b.WriteString("提示：未授予辅助功能权限，无法读取应用内部控件树。请在「设置 → 智能体 → 电脑操控」中授权。\n")
	}
	if len(res.Elements) > 0 {
		fmt.Fprintf(&b, "目标应用「%s」共提取 %d 个可交互控件（可直接用 elementId 点击或输入）：\n", res.TargetApp, len(res.Elements))
		for _, el := range res.Elements {
			cx, cy := el.Bounds.Center()
			fmt.Fprintf(&b, "[%d] %s %q center=(%d,%d) size=%dx%d\n", el.ID, el.Role, el.Label(), cx, cy, el.Bounds.W, el.Bounds.H)
		}
	}
	res.Summary = b.String()
	return res, nil
}

// CaptureScreenshot 截取指定应用窗口或全屏（写入默认快照存储，兼容旧调用）。
func CaptureScreenshot(ctx context.Context, appName string, fullScreen, annotate bool, policy Policy) (ScreenshotResult, error) {
	return CaptureScreenshotWithStore(ctx, DefaultSnapshots, appName, fullScreen, annotate, policy)
}

// CaptureScreenshotWithStore 在指定快照存储下截取指定应用窗口或全屏，并在 annotate=true 时叠加编号框。
func CaptureScreenshotWithStore(ctx context.Context, store *SnapshotStore, appName string, fullScreen, annotate bool, policy Policy) (ScreenshotResult, error) {
	if store == nil {
		store = DefaultSnapshots
	}
	perms := CheckPermissions(false)
	if !perms.ScreenRecording {
		return ScreenshotResult{}, errors.New("未授予 macOS「屏幕录制」权限，无法截取桌面画面；请前往「系统设置 → 隐私与安全性 → 屏幕录制」勾选「行舟」")
	}

	var elements []UIElement
	var snapID, targetApp string
	var winID int
	var originX, originY, logicalW, logicalH int

	if !fullScreen || annotate {
		inspected, err := InspectWithStore(store, appName, 80, policy)
		if err != nil {
			return ScreenshotResult{}, err
		}
		snapID = inspected.SnapshotID
		targetApp = inspected.TargetApp
		elements = inspected.Elements
		if !fullScreen && inspected.WindowID > 0 && inspected.WindowBound.W > 0 && inspected.WindowBound.H > 0 {
			winID = inspected.WindowID
			originX = inspected.WindowBound.X
			originY = inspected.WindowBound.Y
			logicalW = inspected.WindowBound.W
			logicalH = inspected.WindowBound.H
		}
	}
	if logicalW <= 0 || logicalH <= 0 {
		logicalW, logicalH = MainScreenSize()
		originX, originY = 0, 0
	}

	tmpDir, err := os.MkdirTemp("", "xz-screen-*")
	if err != nil {
		return ScreenshotResult{}, err
	}
	defer os.RemoveAll(tmpDir)
	outFile := filepath.Join(tmpDir, "screen.png")

	args := []string{"-x", "-o"}
	if winID > 0 {
		args = append(args, "-l", fmt.Sprintf("%d", winID))
	}
	args = append(args, outFile)

	capCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(capCtx, "/usr/sbin/screencapture", args...)
	if out, err := cmd.CombinedOutput(); err != nil {
		return ScreenshotResult{}, fmt.Errorf("截屏失败（请确认屏幕录制权限）: %s %w", strings.TrimSpace(string(out)), err)
	}
	raw, err := os.ReadFile(outFile)
	if err != nil {
		return ScreenshotResult{}, err
	}
	processed, imgW, imgH, err := ProcessAndAnnotatePNG(raw, originX, originY, logicalW, logicalH, elements, annotate)
	if err != nil {
		return ScreenshotResult{}, err
	}
	return ScreenshotResult{
		SnapshotID:   snapID,
		AppName:      targetApp,
		WindowID:     winID,
		OriginX:      originX,
		OriginY:      originY,
		LogicalW:     logicalW,
		LogicalH:     logicalH,
		ImageW:       imgW,
		ImageH:       imgH,
		Annotated:    annotate && len(elements) > 0,
		ElementCount: len(elements),
		PNGBytes:     processed,
	}, nil
}

// ExecuteAction 执行受安全护栏与急停保护的桌面操控动作（默认快照存储，兼容旧调用）。
func ExecuteAction(ctx context.Context, input ActionInput, policy Policy) (ActionResult, error) {
	return ExecuteActionWithStore(ctx, DefaultSnapshots, input, policy)
}

// ExecuteActionWithStore 执行桌面操控动作，按 elementId 操作时校验会话快照的时效与前台应用一致性。
func ExecuteActionWithStore(ctx context.Context, store *SnapshotStore, input ActionInput, policy Policy) (ActionResult, error) {
	if err := CheckNotAborted(); err != nil {
		return ActionResult{}, err
	}
	if err := ctx.Err(); err != nil {
		return ActionResult{}, err
	}
	if store == nil {
		store = DefaultSnapshots
	}
	act := strings.ToLower(strings.TrimSpace(input.Action))
	if act == "wait" {
		ms := input.WaitMs
		if ms <= 0 {
			ms = 500
		}
		if ms > 10000 {
			ms = 10000
		}
		select {
		case <-time.After(time.Duration(ms) * time.Millisecond):
			return ActionResult{Action: "wait", Detail: fmt.Sprintf("等待 %dms 完成", ms)}, nil
		case <-ctx.Done():
			return ActionResult{}, ctx.Err()
		}
	}

	if act == "focus_app" {
		app := strings.TrimSpace(input.App)
		if app == "" {
			return ActionResult{}, errors.New("focus_app 需要提供 app（应用名或 BundleID）")
		}
		if err := policy.CheckAppAllowed(app, app); err != nil {
			return ActionResult{}, err
		}
		cApp := C.CString(app)
		defer C.free(unsafe.Pointer(cApp))
		pid := int(C.xzFocusApp(cApp, 1))
		if pid <= 0 {
			return ActionResult{}, fmt.Errorf("未找到或无法启动应用「%s」", app)
		}
		return ActionResult{Action: "focus_app", App: app, Detail: fmt.Sprintf("已激活应用「%s」（PID %d）", app, pid)}, nil
	}

	perms := CheckPermissions(false)
	if !perms.Accessibility {
		return ActionResult{}, errors.New("未授予 macOS「辅助功能」权限，无法执行键鼠操作；请在「系统设置 → 隐私与安全性 → 辅助功能」勾选「行舟」")
	}

	// 检查当前前台应用是否命中安全黑名单，避免误操作钥匙串或密码管理器。
	if windows, err := ListWindows(); err == nil {
		for _, w := range windows {
			if w.Frontmost {
				if pErr := policy.CheckAppAllowed(w.AppName, w.BundleID); pErr != nil {
					return ActionResult{}, pErr
				}
				break
			}
		}
	}

	// 可选先切到指定应用再操作
	if strings.TrimSpace(input.App) != "" {
		if err := policy.CheckAppAllowed(input.App, input.App); err != nil {
			return ActionResult{}, err
		}
		cApp := C.CString(strings.TrimSpace(input.App))
		pid := int(C.xzFocusApp(cApp, 0))
		C.free(unsafe.Pointer(cApp))
		if pid <= 0 {
			return ActionResult{}, fmt.Errorf("目标应用「%s」当前未运行", input.App)
		}
	}

	resolvePoint := func(elID int, px, py *int) (int, int, string, string, error) {
		if elID > 0 {
			el, snap, err := store.ResolveElement(elID)
			if err != nil {
				return 0, 0, "", "", err
			}
			if err := policy.CheckAppAllowed(snap.AppName, snap.BundleID); err != nil {
				return 0, 0, "", "", err
			}
			windows, _ := ListWindows()
			if err := ValidateSnapshotForAction(snap, windows, time.Now()); err != nil {
				return 0, 0, "", "", err
			}
			cx, cy := el.Bounds.Center()
			return cx, cy, fmt.Sprintf("[%d] %s %q", el.ID, el.Role, el.Label()), snap.AppName, nil
		}
		if px != nil && py != nil {
			return *px, *py, fmt.Sprintf("(%d, %d)", *px, *py), input.App, nil
		}
		return 0, 0, "", "", errors.New("请提供 elementId（优先）或 x/y 逻辑坐标")
	}

	switch act {
	case "click", "double_click", "right_click":
		x, y, desc, app, err := resolvePoint(input.ElementID, input.X, input.Y)
		if err != nil {
			return ActionResult{}, err
		}
		btn, clicks := 0, 1
		if act == "double_click" {
			clicks = 2
		} else if act == "right_click" {
			btn = 1
		}
		if C.xzMouseClick(C.double(x), C.double(y), C.int(btn), C.int(clicks)) != 0 {
			return ActionResult{}, errors.New("发送鼠标点击事件失败")
		}
		return ActionResult{Action: act, App: app, ElementDesc: desc, X: x, Y: y, Detail: fmt.Sprintf("已执行 %s：%s", act, desc)}, nil

	case "move":
		x, y, desc, app, err := resolvePoint(input.ElementID, input.X, input.Y)
		if err != nil {
			return ActionResult{}, err
		}
		if C.xzMouseMove(C.double(x), C.double(y)) != 0 {
			return ActionResult{}, errors.New("移动鼠标失败")
		}
		return ActionResult{Action: act, App: app, ElementDesc: desc, X: x, Y: y, Detail: "已移动鼠标至 " + desc}, nil

	case "drag":
		x1, y1, desc1, app, err := resolvePoint(input.ElementID, input.X, input.Y)
		if err != nil {
			return ActionResult{}, fmt.Errorf("拖拽起点无效: %w", err)
		}
		x2, y2, desc2, _, err := resolvePoint(input.ToElementID, input.ToX, input.ToY)
		if err != nil {
			return ActionResult{}, fmt.Errorf("拖拽终点无效: %w", err)
		}
		if C.xzMouseDrag(C.double(x1), C.double(y1), C.double(x2), C.double(y2)) != 0 {
			return ActionResult{}, errors.New("发送拖拽事件失败")
		}
		return ActionResult{Action: act, App: app, X: x2, Y: y2, Detail: fmt.Sprintf("已从 %s 拖拽至 %s", desc1, desc2)}, nil

	case "scroll":
		x, y := -1, -1
		if input.ElementID > 0 || (input.X != nil && input.Y != nil) {
			rx, ry, _, _, err := resolvePoint(input.ElementID, input.X, input.Y)
			if err != nil {
				return ActionResult{}, err
			}
			x, y = rx, ry
		}
		dy := input.DeltaY
		if dy == 0 && input.DeltaX == 0 {
			dy = -300
		}
		if C.xzMouseScroll(C.double(x), C.double(y), C.int(input.DeltaX), C.int(dy)) != 0 {
			return ActionResult{}, errors.New("发送滚轮滚动事件失败")
		}
		return ActionResult{Action: act, X: x, Y: y, Detail: fmt.Sprintf("已滚动 dx=%d dy=%d", input.DeltaX, dy)}, nil

	case "type":
		if input.Text == "" {
			return ActionResult{}, errors.New("type 动作需要提供非空 text")
		}
		if err := checkActionCanceled(ctx); err != nil {
			return ActionResult{}, err
		}
		desc := ""
		app := input.App
		if input.ElementID > 0 || (input.X != nil && input.Y != nil) {
			x, y, d, a, err := resolvePoint(input.ElementID, input.X, input.Y)
			if err != nil {
				return ActionResult{}, err
			}
			desc, app = d, a
			if err := checkActionCanceled(ctx); err != nil {
				return ActionResult{}, err
			}
			if C.xzMouseClick(C.double(x), C.double(y), 0, 1) != 0 {
				return ActionResult{}, errors.New("点击输入框聚焦失败")
			}
			time.Sleep(80 * time.Millisecond)
		}
		if err := checkActionCanceled(ctx); err != nil {
			return ActionResult{}, err
		}
		if input.ClearFirst {
			_ = C.xzKeyCombo(C.uint16_t(darwinKeyCodes["a"]), C.uint64_t(flagCommand))
			time.Sleep(40 * time.Millisecond)
			_ = C.xzKeyCombo(C.uint16_t(darwinKeyCodes["backspace"]), 0)
			time.Sleep(40 * time.Millisecond)
		}
		if err := checkActionCanceled(ctx); err != nil {
			return ActionResult{}, err
		}
		cText := C.CString(input.Text)
		rc := C.xzPasteText(cText)
		C.free(unsafe.Pointer(cText))
		if rc != 0 {
			return ActionResult{}, errors.New("输入文本失败")
		}
		if input.PressEnter {
			time.Sleep(50 * time.Millisecond)
			// 急停或任务取消后禁止继续按回车提交，避免消息/表单被误发送。
			if err := checkActionCanceled(ctx); err != nil {
				return ActionResult{}, err
			}
			_ = C.xzKeyCombo(C.uint16_t(darwinKeyCodes["enter"]), 0)
		}
		return ActionResult{Action: act, App: app, ElementDesc: desc, Detail: fmt.Sprintf("已输入 %d 字符", len([]rune(input.Text)))}, nil

	case "hotkey":
		code, flags, err := ParseHotkey(input.Keys)
		if err != nil {
			return ActionResult{}, err
		}
		if C.xzKeyCombo(C.uint16_t(code), C.uint64_t(flags)) != 0 {
			return ActionResult{}, errors.New("发送快捷键失败")
		}
		return ActionResult{Action: act, App: input.App, Detail: "已按下快捷键 " + strings.Join(input.Keys, "+")}, nil

	default:
		return ActionResult{}, fmt.Errorf("不支持的桌面动作 %q（支持 focus_app/click/double_click/right_click/move/drag/scroll/type/hotkey/wait）", input.Action)
	}
}

// ParseHotkey 将键名数组（如 ["cmd", "shift", "p"] 或 ["enter"]）解析为 macOS 虚拟键码与修饰键掩码。
func ParseHotkey(keys []string) (uint16, uint64, error) {
	if len(keys) == 0 {
		return 0, 0, errors.New("hotkey 需要提供至少一个按键名，如 [\"cmd\", \"c\"]")
	}
	var flags uint64
	var keyCode uint16
	hasKey := false
	for _, raw := range keys {
		k := strings.ToLower(strings.TrimSpace(raw))
		switch k {
		case "cmd", "command", "meta", "super", "⌘":
			flags |= flagCommand
		case "ctrl", "control", "⌃":
			flags |= flagControl
		case "opt", "option", "alt", "⌥":
			flags |= flagOption
		case "shift", "⇧":
			flags |= flagShift
		default:
			code, ok := darwinKeyCodes[k]
			if !ok {
				return 0, 0, fmt.Errorf("不支持的按键名 %q", raw)
			}
			keyCode = code
			hasKey = true
		}
	}
	if !hasKey {
		return 0, 0, errors.New("快捷键缺少主键（不能只有修饰键）")
	}
	return keyCode, flags, nil
}
