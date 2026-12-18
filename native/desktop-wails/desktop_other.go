//go:build !darwin

// 非 macOS 平台的桌面集成空实现：为快问快捷键与系统通知提供占位函数。
package main

import "context"

// registerQuick 在非 macOS 平台上不注册全局热键。
func registerQuick(context.Context, func()) {}

// notify 在非 macOS 平台上暂不发送系统通知。
func notify(string) {}

// notifyWithTitle 在非 macOS 平台上暂不发送系统通知。
func notifyWithTitle(string, string) {}

// setDockBadge 在非 macOS 平台上不设置 Dock 角标。
func setDockBadge(int) {}

// CloseQuick 在非 macOS 平台上为退出快问模式的空实现。
func (a *App) CloseQuick() {}
