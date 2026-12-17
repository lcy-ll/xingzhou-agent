//go:build darwin

// macOS 桌面集成桥接：通过 cgo 连接全局快问快捷键、浮动窗口恢复与系统通知能力。
package main

/*
#cgo LDFLAGS: -framework Carbon -framework UserNotifications
#include <stdlib.h>
void xzRegister(void);
void xzNotify(const char* text);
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
var quickOnce sync.Once

// registerQuick 注册一次全局快问热键，并在触发时向前端发送 desktop:quick 事件。
func registerQuick(ctx context.Context) {
	quickOnce.Do(func() {
		triggerQuick = func() { runtime.EventsEmit(ctx, "desktop:quick") }
		C.xzRegister()
	})
}

// xzQuick 由原生热键回调触发，异步通知前端弹出快问界面。
//export xzQuick
func xzQuick() { go triggerQuick() }

// CloseQuick 退出快问模式并恢复主窗口原有的位置、尺寸与层级。
func (a *App) CloseQuick() { C.xzRestore() }

// notify 调用 macOS UserNotifications 在应用处于后台时发送系统通知。
func notify(text string) {
	value := C.CString(text)
	defer C.free(unsafe.Pointer(value))
	C.xzNotify(value)
}
