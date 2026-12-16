//go:build darwin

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

func registerQuick(ctx context.Context) {
	quickOnce.Do(func() {
		triggerQuick = func() { runtime.EventsEmit(ctx, "desktop:quick") }
		C.xzRegister()
	})
}

//export xzQuick
func xzQuick() { go triggerQuick() }

func (a *App) CloseQuick() { C.xzRestore() }
func notify(text string) {
	value := C.CString(text)
	defer C.free(unsafe.Pointer(value))
	C.xzNotify(value)
}
