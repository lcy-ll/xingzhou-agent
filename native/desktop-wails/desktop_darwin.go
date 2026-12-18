//go:build darwin

// macOS 桌面集成桥接：通过 cgo 连接全局快问快捷键、浮动窗口恢复与系统通知能力。
package main

/*
#cgo LDFLAGS: -framework Carbon -framework UserNotifications
#include <stdlib.h>
void xzRegister(void);
void xzNotify(const char* text);
void xzNotifyWithTitle(const char* title, const char* text);
void xzSetDockBadge(int count);
void xzRestore(void);
*/
import "C"
import (
	"context"
	"github.com/wailsapp/wails/v2/pkg/runtime"
	"sync"
	"unsafe"
)

var triggerQuick func()
var triggerEmergencyStop func()
var quickOnce sync.Once

// registerQuick 注册一次全局热键（⌘⌥K 快问与 ⌘⇧Esc 急停），并在触发时回调 Go 逻辑。
func registerQuick(ctx context.Context, onEmergencyStop func()) {
	quickOnce.Do(func() {
		triggerQuick = func() { runtime.EventsEmit(ctx, "desktop:quick") }
		triggerEmergencyStop = onEmergencyStop
		C.xzRegister()
	})
}

// xzQuick 由原生热键回调触发，异步通知前端弹出快问界面。
//
//export xzQuick
func xzQuick() {
	if triggerQuick != nil {
		go triggerQuick()
	}
}

// xzEmergencyStop 由全局 ⌘⇧Esc 热键回调触发，异步中止所有活跃桌面操控任务。
//
//export xzEmergencyStop
func xzEmergencyStop() {
	if triggerEmergencyStop != nil {
		go triggerEmergencyStop()
	}
}

// CloseQuick 退出快问模式并恢复主窗口原有的位置、尺寸与层级。
func (a *App) CloseQuick() { C.xzRestore() }

// notify 调用 macOS UserNotifications 在应用处于后台时发送系统通知（默认标题「行舟」）。
func notify(text string) {
	notifyWithTitle("行舟", text)
}

// notifyWithTitle 发送带自定义标题的 macOS 系统通知。
func notifyWithTitle(title, text string) {
	cTitle := C.CString(title)
	cText := C.CString(text)
	defer C.free(unsafe.Pointer(cTitle))
	defer C.free(unsafe.Pointer(cText))
	C.xzNotifyWithTitle(cTitle, cText)
}

// setDockBadge 设置或清除 Dock 图标角标数字。
func setDockBadge(count int) {
	C.xzSetDockBadge(C.int(count))
}
