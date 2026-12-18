// preview.go 保存最近一次桌面/浏览器操控画面与动作状态，供前端「操作电脑」实时浮窗轮询展示（仅存本机内存）。
package computer

import (
	"sync"
	"time"
)

// PreviewState 描述当前或最近一次电脑操控的实时预览状态；ImageBase64 为 PNG 字节的 JSON Base64 表示。
type PreviewState struct {
	Version     int64  `json:"version"`
	Changed     bool   `json:"changed"`
	AppName     string `json:"appName,omitempty"`
	Action      string `json:"action,omitempty"`
	Detail      string `json:"detail,omitempty"`
	UpdatedAt   string `json:"updatedAt,omitempty"`
	ImageBase64 []byte `json:"imageBase64,omitempty"`
}

var (
	previewMu      sync.RWMutex
	previewVersion int64
	previewApp     string
	previewAction  string
	previewDetail  string
	previewAt      time.Time
	previewPNG     []byte
)

// SetPreview 记录一次新的界面截图与动作说明，并递增版本号通知轮询方更新。
func SetPreview(appName, action, detail string, png []byte) {
	previewMu.Lock()
	defer previewMu.Unlock()
	previewVersion++
	if appName != "" {
		previewApp = appName
	}
	previewAction = action
	previewDetail = detail
	previewAt = time.Now()
	if len(png) > 0 {
		previewPNG = append(previewPNG[:0], png...)
	}
}

// UpdatePreviewMeta 只更新动作说明/状态而不替换最近一张截图，用于动作开始或截图不可用时保持界面有反馈。
func UpdatePreviewMeta(appName, action, detail string) {
	previewMu.Lock()
	defer previewMu.Unlock()
	previewVersion++
	if appName != "" {
		previewApp = appName
	}
	previewAction = action
	previewDetail = detail
	previewAt = time.Now()
}

// PreviewSince 返回当前预览状态；版本号未变化且未请求首帧时只返回轻量元数据，避免持续传输大图。
func PreviewSince(since int64) PreviewState {
	previewMu.RLock()
	defer previewMu.RUnlock()
	out := PreviewState{
		Version: previewVersion,
		Changed: previewVersion != since,
		AppName: previewApp,
		Action:  previewAction,
		Detail:  previewDetail,
	}
	if !previewAt.IsZero() {
		out.UpdatedAt = previewAt.Format(time.RFC3339)
	}
	if out.Changed && len(previewPNG) > 0 {
		out.ImageBase64 = append([]byte(nil), previewPNG...)
	}
	return out
}

// ClearPreview 清空实时预览状态（急停或任务彻底结束后调用）。
func ClearPreview() {
	previewMu.Lock()
	defer previewMu.Unlock()
	previewVersion++
	previewApp = ""
	previewAction = ""
	previewDetail = ""
	previewAt = time.Time{}
	previewPNG = nil
}
