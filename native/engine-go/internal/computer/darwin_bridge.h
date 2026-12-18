// macOS 原生电脑操控 C 接口声明：涵盖权限检查、窗口列表、无障碍控件树遍历与 CGEvent 键鼠模拟。
#ifndef XINGZHOU_COMPUTER_DARWIN_H
#define XINGZHOU_COMPUTER_DARWIN_H

#include <stdint.h>

// 检查当前进程是否已获 macOS 辅助功能（Accessibility）权限（prompt=1 时弹出系统引导框）。
int xzCheckAccessibility(int prompt);

// 检查当前进程是否已获 macOS 屏幕录制（Screen Recording）权限（prompt=1 时触发系统授权请求）。
int xzCheckScreenRecording(int prompt);

// 获取主显示器逻辑宽高（单位 pt）。
void xzMainScreenSize(int *width, int *height);

// 返回当前所有可见桌面窗口的 JSON 数组（调用方需用 free 释放返回字符串）。
char *xzListWindowsJSON(void);

// 激活或打开指定应用名称或 BundleID，成功返回目标 PID，失败返回 -1。
int xzFocusApp(const char *appNameOrBundle, int launchIfNeeded);

// 遍历指定 PID 应用的无障碍控件树，返回可交互元素 JSON 数组（调用方需用 free 释放）。
char *xzInspectAppUIJSON(int pid, int maxElements);

// 发送鼠标点击/双击/右键事件（button: 0=左键, 1=右键, 2=中键）。
int xzMouseClick(double x, double y, int button, int clickCount);

// 移动鼠标到指定逻辑坐标。
int xzMouseMove(double x, double y);

// 按住左键从 (x1, y1) 平滑拖拽到 (x2, y2)。
int xzMouseDrag(double x1, double y1, double x2, double y2);

// 在指定坐标发送像素级滚轮滚动事件（dy>0 向上滚，dy<0 向下滚）。
int xzMouseScroll(double x, double y, int dx, int dy);

// 发送组合快捷键（keyCode 为 macOS 虚拟键码，flags 为 CGEventFlags 修饰键位掩码）。
int xzKeyCombo(uint16_t keyCode, uint64_t flags);

// 通过保留原剪贴板的粘贴方式稳定输入任意 UTF-8 文本（完美支持中文与多行文本）。
int xzPasteText(const char *utf8Text);

#endif
