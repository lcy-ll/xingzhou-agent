//go:build darwin

// macOS 原生文件对话框桥接：在 AppKit 主线程调度目录选择与文件保存面板并串行回传结果。
package main

/*
#cgo darwin LDFLAGS: -framework Cocoa
#include <stdlib.h>

void xingzhouPickDirectory(const char* title);
void xingzhouSaveFile(const char* title, const char* defaultName);
*/
import "C"

import (
	"context"
	"errors"
	"sync"
	"unsafe"
)

var nativeDialogState struct {
	mu sync.Mutex
	ch chan string
}

// runNativeDialog 串行化系统对话框调用；原生侧在 AppKit 主线程弹出面板，
// 通过同 goroutine 通道把最终路径（取消为空字符串）交回。
func runNativeDialog(start func()) (string, error) {
	ch := make(chan string, 1)
	nativeDialogState.mu.Lock()
	if nativeDialogState.ch != nil {
		nativeDialogState.mu.Unlock()
		return "", errors.New("已有系统对话框正在显示")
	}
	nativeDialogState.ch = ch
	nativeDialogState.mu.Unlock()

	start()
	return <-ch, nil
}

// xingzhouNativeDialogResult 接收原生面板回调传回的路径并唤醒等待中的 Go 调用方。
//export xingzhouNativeDialogResult
func xingzhouNativeDialogResult(cpath *C.char) {
	path := C.GoString(cpath)
	nativeDialogState.mu.Lock()
	ch := nativeDialogState.ch
	nativeDialogState.ch = nil
	nativeDialogState.mu.Unlock()
	if ch != nil {
		ch <- path
	}
}

// pickDirectoryDialog 调起主线程上的 NSOpenPanel。Wails 自带的目录对话框会在
// Go 回调 goroutine 中直接创建 AppKit 面板，在 macOS 26 上会出现面板卡死。
func pickDirectoryDialog(_ context.Context, title string) (string, error) {
	cTitle := C.CString(title)
	defer C.free(unsafe.Pointer(cTitle))
	return runNativeDialog(func() {
		C.xingzhouPickDirectory(cTitle)
	})
}

// saveFileDialog 调起主线程上的 NSSavePanel。
func saveFileDialog(_ context.Context, title, defaultName string) (string, error) {
	cTitle := C.CString(title)
	defer C.free(unsafe.Pointer(cTitle))
	cName := C.CString(defaultName)
	defer C.free(unsafe.Pointer(cName))
	return runNativeDialog(func() {
		C.xingzhouSaveFile(cTitle, cName)
	})
}
