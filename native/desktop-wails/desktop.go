// 桌面后台守护：提供防休眠定时心跳，并转发桌面状态事件。
package main

import (
	"context"
	"github.com/wailsapp/wails/v2/pkg/runtime"
	"time"
)

// 定时唤醒由原生进程负责，后台 WebView 可能暂停计时器；同时注册全局快问与急停热键。
func desktopReady(ctx context.Context, onEmergencyStop func()) {
	registerQuick(ctx, onEmergencyStop)
	go func() {
		ticker := time.NewTicker(30 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				runtime.EventsEmit(ctx, "desktop:tick")
			}
		}
	}()
}
