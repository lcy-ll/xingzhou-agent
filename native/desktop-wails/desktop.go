// 桌面后台守护与通知文案提取：提供防休眠定时心跳，并将关键任务事件转为系统通知文本。
package main

import (
	"bytes"
	"context"
	"encoding/json"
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

// notification 根据引擎推送的任务完成或审批请求事件生成系统通知文案，不需提醒时返回空串。
func notification(event json.RawMessage, now time.Time) string {
	if !bytes.Contains(event, []byte("task.finished")) && !bytes.Contains(event, []byte("approval.required")) {
		return ""
	}
	var e struct {
		Type string
		At   time.Time
		Data struct {
			Status, Tool string
			DurationMS   int64
		}
	}
	if json.Unmarshal(event, &e) != nil || now.Sub(e.At) > time.Minute {
		return ""
	}
	switch e.Type {
	case "approval.required":
		if e.Data.Tool == "ask_user" {
			return "有个问题等你回答"
		}
		return "任务正在等待审批"
	case "task.finished":
		if e.Data.Status == "failed" {
			return "任务执行失败"
		}
		if e.Data.Status == "completed" && e.Data.DurationMS >= 30000 {
			return "长任务已完成"
		}
	}
	return ""
}
