// UI 回归默认在隐藏窗口里运行：仍然是真实的 Electron 主进程 + preload + renderer，
// 但 BrowserWindow 以 show: false 创建、Dock 图标也隐藏，用户桌面上不会弹出窗口。
// 只有需要人工观察界面时才设置 XINGZHOU_VISIBLE_UI=1（会真的弹窗，必须先征得用户同意）。
export const visibleUi = process.env.XINGZHOU_VISIBLE_UI === '1';

export const hiddenWindowEnv = visibleUi ? {} : { XINGZHOU_TEST_HIDDEN: '1' };
