//go:build !darwin || !cgo

// 非 macOS 平台电脑操控占位实现：安全返回不支持提示，保证跨平台编译通过。
package computer

import (
	"context"
	"errors"
)

// CheckPermissions 在非 macOS 平台返回未支持状态。
func CheckPermissions(_ bool) Permissions {
	return Permissions{Supported: false, Hint: "原生桌面操控目前仅支持 macOS。"}
}

// OpenPermissionSettings 在非 macOS 平台返回不支持错误。
func OpenPermissionSettings(_ string) error {
	return errors.New("仅 macOS 支持打开系统隐私权限面板")
}

// ListWindows 在非 macOS 平台返回不支持错误。
func ListWindows() ([]WindowInfo, error) {
	return nil, errors.New("仅 macOS 支持列举桌面窗口")
}

// MainScreenSize 在非 macOS 平台返回零尺寸。
func MainScreenSize() (int, int) { return 0, 0 }

// Inspect 在非 macOS 平台返回不支持错误。
func Inspect(_ string, _ int, _ Policy) (InspectResult, error) {
	return InspectWithStore(nil, "", 0, Policy{})
}

// InspectWithStore 在非 macOS 平台返回不支持错误。
func InspectWithStore(_ *SnapshotStore, _ string, _ int, _ Policy) (InspectResult, error) {
	return InspectResult{}, errors.New("原生桌面操控目前仅支持 macOS")
}

// CaptureScreenshot 在非 macOS 平台返回不支持错误。
func CaptureScreenshot(_ context.Context, _ string, _, _ bool, _ Policy) (ScreenshotResult, error) {
	return CaptureScreenshotWithStore(nil, nil, "", false, false, Policy{})
}

// CaptureScreenshotWithStore 在非 macOS 平台返回不支持错误。
func CaptureScreenshotWithStore(_ context.Context, _ *SnapshotStore, _ string, _, _ bool, _ Policy) (ScreenshotResult, error) {
	return ScreenshotResult{}, errors.New("原生截屏目前仅支持 macOS")
}

// ExecuteAction 在非 macOS 平台返回不支持错误。
func ExecuteAction(_ context.Context, _ ActionInput, _ Policy) (ActionResult, error) {
	return ExecuteActionWithStore(nil, nil, ActionInput{}, Policy{})
}

// ExecuteActionWithStore 在非 macOS 平台返回不支持错误。
func ExecuteActionWithStore(_ context.Context, _ *SnapshotStore, _ ActionInput, _ Policy) (ActionResult, error) {
	return ActionResult{}, errors.New("原生桌面键鼠操控目前仅支持 macOS")
}

// ParseHotkey 在非 macOS 平台返回不支持错误。
func ParseHotkey(_ []string) (uint16, uint64, error) {
	return 0, 0, errors.New("仅 macOS 支持原生快捷键映射")
}
