//go:build darwin

// macOS 平台链接配置：为原生文件对话框声明 UniformTypeIdentifiers 系统框架依赖。
package main

/*
#cgo darwin LDFLAGS: -framework UniformTypeIdentifiers
*/
import "C"
