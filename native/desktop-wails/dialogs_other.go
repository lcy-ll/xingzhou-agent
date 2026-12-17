//go:build !darwin

// 非 macOS 平台的文件对话框实现：直接委托 Wails 运行时弹出系统目录选择与文件保存框。
package main

import (
	"context"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// pickDirectoryDialog 调起系统原生目录选择框并返回所选路径。
func pickDirectoryDialog(ctx context.Context, title string) (string, error) {
	return runtime.OpenDirectoryDialog(ctx, runtime.OpenDialogOptions{
		Title:                title,
		CanCreateDirectories: true,
	})
}

// saveFileDialog 调起带 Markdown/文本过滤器的系统保存文件对话框。
func saveFileDialog(ctx context.Context, title, defaultName string) (string, error) {
	return runtime.SaveFileDialog(ctx, runtime.SaveDialogOptions{
		Title:           title,
		DefaultFilename: defaultName,
		Filters: []runtime.FileFilter{
			{DisplayName: "Markdown (*.md)", Pattern: "*.md"},
			{DisplayName: "文本文件 (*.txt)", Pattern: "*.txt"},
		},
	})
}
