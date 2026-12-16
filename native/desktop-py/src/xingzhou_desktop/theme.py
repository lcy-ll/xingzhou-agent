"""原生 macOS 极简深色主题、SVG 图标与时间格式化工具。"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone

from PySide6.QtCore import QByteArray, QRectF, Qt
from PySide6.QtGui import QIcon, QPainter, QPixmap
from PySide6.QtSvg import QSvgRenderer


@dataclass(frozen=True)
class ThemeTokens:
    """参照 macOS HIG 深色层级的极简配色令牌。"""

    sidebar_bg: str = "#161618"
    canvas_bg: str = "#1C1C1E"
    surface_bg: str = "#242426"
    surface_elevated: str = "#2C2C2E"
    hover_bg: str = "#2C2C30"
    active_bg: str = "#343439"
    border: str = "#2F2F33"
    border_strong: str = "#3E3E44"
    text_primary: str = "#F5F5F7"
    text_body: str = "#E5E5EA"
    text_secondary: str = "#98989F"
    text_tertiary: str = "#6E6E73"
    accent: str = "#0A84FF"
    accent_hover: str = "#2693FF"
    accent_surface: str = "#143A6B"
    green: str = "#30D158"
    amber: str = "#FF9F0A"
    red: str = "#FF453A"
    font_ui: str = '-apple-system, "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif'
    font_mono: str = '"SF Mono", Menlo, Monaco, Consolas, monospace'


TOKENS = ThemeTokens()

# 简洁细线 SVG 图标路径（20x20 视口），保证 Retina 屏幕锐利显示。
_ICON_PATHS: dict[str, str] = {
    "new_chat": '<rect x="3.5" y="3.5" width="13" height="13" rx="3.2"/><path d="M10 7v6M7 10h6"/>',
    "folder": '<path d="M2.8 6.2a1.8 1.8 0 0 1 1.8-1.8h3.4l1.5 1.8h5.9a1.8 1.8 0 0 1 1.8 1.8v6.2a1.8 1.8 0 0 1-1.8 1.8H4.6a1.8 1.8 0 0 1-1.8-1.8V6.2z"/>',
    "chat": '<path d="M4.5 4.8h11a2 2 0 0 1 2 2v5.4a2 2 0 0 1-2 2H9l-3.2 2.4v-2.4H4.5a2 2 0 0 1-2-2V6.8a2 2 0 0 1 2-2z"/>',
    "image": '<rect x="3" y="4" width="14" height="12" rx="2.2"/><circle cx="7.4" cy="8.2" r="1.2"/><path d="M4.2 14l3.8-3.6 2.7 2.5 2-1.8 3.1 2.9"/>',
    "send": '<path d="M10 15.5V4.8M5.6 9.1L10 4.6l4.4 4.5"/>',
    "stop": '<rect x="6" y="6" width="8" height="8" rx="1.6" fill="currentColor" stroke="none"/>',
    "review": '<rect x="3" y="4" width="14" height="12" rx="2.2"/><path d="M11.8 4v12"/>',
    "search": '<circle cx="9.2" cy="9.2" r="4.8"/><path d="M13 13l3.6 3.6"/>',
    "chevron_down": '<path d="M5.8 8l4.2 4.2L14.2 8"/>',
    "chevron_right": '<path d="M8 5.8l4.2 4.2L8 14.2"/>',
    "close": '<path d="M5.8 5.8l8.4 8.4M14.2 5.8l-8.4 8.4"/>',
    "sparkle": '<path d="M10 3.2l1.4 4.2 4.2 1.4-4.2 1.4-1.4 4.2-1.4-4.2-4.2-1.4 4.2-1.4z"/>',
    "undo": '<path d="M5.2 8.2H12a3.8 3.8 0 1 1 0 7.6H8.6"/><path d="M7.6 5.5L4.8 8.2l2.8 2.7"/>',
    "file": '<path d="M6 3.5h5.4l3.6 3.6v9.4a1.2 1.2 0 0 1-1.2 1.2H6a1.2 1.2 0 0 1-1.2-1.2V4.7A1.2 1.2 0 0 1 6 3.5z"/><path d="M11.2 3.6v3.7h3.7"/>',
    "link": '<path d="M8.6 11.4l2.8-2.8"/><path d="M7.2 8.8L5.6 10.4a2.8 2.8 0 0 0 4 4l1.6-1.6"/><path d="M12.8 11.2l1.6-1.6a2.8 2.8 0 0 0-4-4L8.8 7.2"/>',
    "refresh": '<path d="M15.8 10a5.8 5.8 0 1 1-1.5-3.9"/><path d="M15.8 4.4v3h-3"/>',
    "settings": '<circle cx="10" cy="10" r="2.6"/><path d="M10 3.2v1.9M10 14.9v1.9M3.2 10h1.9M14.9 10h1.9M5.2 5.2l1.3 1.3M13.5 13.5l1.3 1.3M14.8 5.2l-1.3 1.3M6.5 13.5l-1.3 1.3"/>',
    "eye": '<path d="M2.6 10s2.8-4.6 7.4-4.6 7.4 4.6 7.4 4.6-2.8 4.6-7.4 4.6S2.6 10 2.6 10z"/><circle cx="10" cy="10" r="2.1"/>',
    "eye_off": '<path d="M3.4 3.4l13.2 13.2"/><path d="M8.2 5.7A7.6 7.6 0 0 1 10 5.4c4.6 0 7.4 4.6 7.4 4.6a12.8 12.8 0 0 1-2.5 2.9"/><path d="M11.7 14.3A7.4 7.4 0 0 1 10 14.6C5.4 14.6 2.6 10 2.6 10a13 13 0 0 1 2.9-3.2"/>',
}


def svg_icon(name: str, color: str = TOKENS.text_secondary, size: int = 16) -> QIcon:
    """将内置 SVG 路径按 2x 清晰度渲染为 QIcon。"""
    body = _ICON_PATHS.get(name, _ICON_PATHS["chat"])
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" '
        f'fill="none" stroke="{color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">'
        f"{body}</svg>"
    )
    renderer = QSvgRenderer(QByteArray(svg.encode("utf-8")))
    dpr = 2
    pixmap = QPixmap(size * dpr, size * dpr)
    pixmap.setDevicePixelRatio(dpr)
    pixmap.fill(Qt.GlobalColor.transparent)
    painter = QPainter(pixmap)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing)
    renderer.render(painter, QRectF(0, 0, size, size))
    painter.end()
    return QIcon(pixmap)


def format_relative_time(iso_text: str, now: datetime | None = None) -> str:
    """将 UTC RFC 3339 时间转换为简洁中文相对时间。"""
    if not iso_text:
        return ""
    try:
        dt = datetime.fromisoformat(iso_text.replace("Z", "+00:00"))
    except ValueError:
        return ""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    local_dt = dt.astimezone()
    current = (now or datetime.now(timezone.utc)).astimezone()
    delta = (current - local_dt).total_seconds()
    if delta < 60:
        return "刚刚"
    if delta < 3600:
        return f"{int(delta // 60)}分钟前"
    if local_dt.date() == current.date():
        return f"{int(delta // 3600)}小时前"
    if (current.date() - local_dt.date()).days == 1:
        return "昨天"
    if local_dt.year == current.year:
        return f"{local_dt.month}月{local_dt.day}日"
    return local_dt.strftime("%Y-%m-%d")


def format_bytes(size: int) -> str:
    if size < 1024:
        return f"{size} B"
    if size < 1024 * 1024:
        return f"{size / 1024:.1f} KB"
    return f"{size / (1024 * 1024):.2f} MB"


def build_stylesheet(ui_font_size: int = 13) -> str:
    """生成作用域明确的原生 macOS 极简深色样式表。"""
    t = TOKENS
    return f"""
    QMainWindow, QDialog {{
        background-color: {t.canvas_bg};
        color: {t.text_primary};
        font-family: {t.font_ui};
        font-size: {ui_font_size}px;
    }}
    QWidget {{
        color: {t.text_primary};
        font-family: {t.font_ui};
    }}
    QSplitter::handle {{
        background-color: {t.border};
    }}
    QSplitter::handle:horizontal {{
        width: 1px;
    }}
    QScrollBar:vertical {{
        background: transparent;
        width: 8px;
        margin: 4px 1px;
    }}
    QScrollBar::handle:vertical {{
        background: #3F3F46;
        border-radius: 4px;
        min-height: 28px;
    }}
    QScrollBar::handle:vertical:hover {{
        background: #55555E;
    }}
    QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical,
    QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical {{
        background: transparent;
        height: 0px;
    }}
    QScrollBar:horizontal {{
        background: transparent;
        height: 8px;
        margin: 1px 4px;
    }}
    QScrollBar::handle:horizontal {{
        background: #3F3F46;
        border-radius: 4px;
        min-width: 28px;
    }}
    QScrollBar::add-line:horizontal, QScrollBar::sub-line:horizontal,
    QScrollBar::add-page:horizontal, QScrollBar::sub-page:horizontal {{
        background: transparent;
        width: 0px;
    }}

    /* 左侧边栏 */
    #SidebarPanel {{
        background-color: {t.sidebar_bg};
        border-right: 1px solid {t.border};
    }}
    #BrandLabel {{
        font-size: 15px;
        font-weight: 600;
        color: {t.text_primary};
        letter-spacing: 0.4px;
    }}
    #ModeBadge {{
        font-size: 11px;
        color: {t.text_secondary};
        background-color: {t.surface_bg};
        border: 1px solid {t.border};
        border-radius: 9px;
        padding: 1px 7px;
    }}
    #PrimaryActionBtn {{
        background-color: {t.surface_bg};
        color: {t.text_primary};
        border: 1px solid {t.border_strong};
        border-radius: 8px;
        padding: 7px 11px;
        font-weight: 500;
        text-align: left;
    }}
    #PrimaryActionBtn:hover {{
        background-color: {t.hover_bg};
        border-color: #4D4D54;
    }}
    #SidebarSearch {{
        background-color: {t.canvas_bg};
        color: {t.text_primary};
        border: 1px solid {t.border};
        border-radius: 7px;
        padding: 5px 9px;
        font-size: 12px;
    }}
    #SidebarSearch:focus {{
        border-color: {t.accent};
    }}
    #SidebarSectionTitle {{
        color: {t.text_tertiary};
        font-size: 11px;
        font-weight: 600;
        padding: 4px 6px 2px 6px;
    }}
    #SessionList {{
        background: transparent;
        border: none;
        outline: none;
    }}

    /* 顶部极简标题栏 */
    #ChatHeader {{
        background-color: {t.canvas_bg};
        border-bottom: 1px solid {t.border};
    }}
    #ChatTitleLabel {{
        font-size: 13.5px;
        font-weight: 600;
        color: {t.text_primary};
    }}
    #HeaderProjectPill {{
        font-size: 12px;
        color: {t.text_secondary};
        background-color: {t.surface_bg};
        border: 1px solid {t.border};
        border-radius: 6px;
        padding: 3px 8px;
    }}
    #StatusPill {{
        font-size: 11.5px;
        color: {t.text_secondary};
        padding: 2px 8px;
        border-radius: 9px;
        background-color: {t.surface_bg};
    }}
    #StatusPill[state="running"] {{
        color: {t.accent};
        background-color: #132A46;
    }}
    #StatusPill[state="completed"] {{
        color: {t.green};
        background-color: #14321D;
    }}
    #StatusPill[state="failed"], #StatusPill[state="cancelled"] {{
        color: {t.red};
        background-color: #36191A;
    }}
    #StatusPill[state="interrupted"] {{
        color: {t.amber};
        background-color: #332612;
    }}

    /* 通用轻按钮 */
    QPushButton[variant="ghost"] {{
        background: transparent;
        color: {t.text_secondary};
        border: 1px solid transparent;
        border-radius: 7px;
        padding: 4px 9px;
        font-size: 12px;
    }}
    QPushButton[variant="ghost"]:hover:enabled {{
        background-color: {t.hover_bg};
        color: {t.text_primary};
    }}
    QPushButton[variant="ghost"]:disabled {{
        color: {t.text_tertiary};
    }}
    QPushButton[variant="outline"] {{
        background-color: {t.surface_bg};
        color: {t.text_primary};
        border: 1px solid {t.border_strong};
        border-radius: 7px;
        padding: 4px 10px;
        font-size: 12px;
    }}
    QPushButton[variant="outline"]:hover:enabled {{
        background-color: {t.surface_elevated};
        border-color: #54545C;
    }}
    QPushButton[variant="danger"] {{
        background-color: transparent;
        color: {t.red};
        border: 1px solid #522829;
        border-radius: 7px;
        padding: 4px 10px;
        font-size: 12px;
    }}
    QPushButton[variant="danger"]:hover:enabled {{
        background-color: #35191A;
    }}

    /* 提示条 */
    #NoticeBanner {{
        border-radius: 8px;
        padding: 7px 12px;
        font-size: 12px;
    }}
    #NoticeBanner[level="info"] {{
        background-color: #162B45;
        border: 1px solid #234770;
        color: #D7E8FF;
    }}
    #NoticeBanner[level="warn"] {{
        background-color: #332814;
        border: 1px solid #54411E;
        color: #FFE3B3;
    }}
    #NoticeBanner[level="error"] {{
        background-color: #381B1C;
        border: 1px solid #5C2B2D;
        color: #FFD2CF;
    }}

    /* 对话区 */
    #ThreadScroll {{
        background-color: {t.canvas_bg};
        border: none;
    }}
    #UserBubble {{
        background-color: {t.accent_surface};
        border: 1px solid #1E4F8C;
        border-radius: 14px;
    }}
    #UserText {{
        color: {t.text_primary};
        font-size: 13.5px;
    }}
    #ToolStatusPill {{
        background-color: {t.surface_bg};
        border: 1px solid {t.border};
        border-radius: 8px;
        padding: 5px 10px;
        color: {t.text_secondary};
        font-size: 12px;
    }}
    #CodeBlockFrame {{
        background-color: #141416;
        border: 1px solid {t.border_strong};
        border-radius: 9px;
    }}
    #CodeBlockHeader {{
        background-color: #1D1D20;
        border-bottom: 1px solid {t.border};
        border-top-left-radius: 8px;
        border-top-right-radius: 8px;
    }}
    #CodeBlockLang {{
        color: {t.text_secondary};
        font-family: {t.font_mono};
        font-size: 11px;
    }}
    #CodeBlockEditor {{
        background: transparent;
        border: none;
        color: #ECECF0;
        font-family: {t.font_mono};
        font-size: 12px;
        padding: 8px 10px;
    }}

    /* 产物与来源芯片 */
    QPushButton[variant="chip"] {{
        background-color: {t.surface_bg};
        color: #6BB4FF;
        border: 1px solid {t.border_strong};
        border-radius: 7px;
        padding: 4px 9px;
        font-family: {t.font_mono};
        font-size: 11.5px;
    }}
    QPushButton[variant="chip"]:hover {{
        background-color: {t.surface_elevated};
        border-color: #54545C;
    }}
    QPushButton[variant="source-chip"] {{
        background-color: {t.surface_bg};
        color: {t.text_body};
        border: 1px solid {t.border_strong};
        border-radius: 7px;
        padding: 4px 9px;
        font-size: 11.5px;
    }}
    QPushButton[variant="source-chip"]:hover {{
        background-color: {t.surface_elevated};
        color: {t.text_primary};
    }}

    /* 底部悬浮输入框 */
    #ComposerCard {{
        background-color: {t.surface_bg};
        border: 1px solid {t.border_strong};
        border-radius: 14px;
    }}
    #ComposerInput {{
        background: transparent;
        border: none;
        color: {t.text_primary};
        font-size: 13.5px;
        selection-background-color: {t.accent};
    }}
    #SendButton {{
        background-color: {t.accent};
        color: #FFFFFF;
        border: none;
        border-radius: 8px;
        padding: 5px 12px;
        font-weight: 600;
        font-size: 12.5px;
    }}
    #SendButton:hover:enabled {{
        background-color: {t.accent_hover};
    }}
    #SendButton:disabled {{
        background-color: #2E3440;
        color: {t.text_tertiary};
    }}
    #StopButton {{
        background-color: #422021;
        color: #FFB4AE;
        border: 1px solid #632F31;
        border-radius: 8px;
        padding: 5px 12px;
        font-weight: 600;
        font-size: 12.5px;
    }}
    #StopButton:hover {{
        background-color: #522728;
    }}

    /* 左侧轮次导航条 */
    #TurnNavRail {{
        background: transparent;
    }}
    #TurnPreviewTooltip {{
        background-color: {t.surface_elevated};
        border: 1px solid {t.border_strong};
        border-radius: 9px;
        padding: 8px 10px;
    }}

    /* 右侧代码审查抽屉 */
    #ReviewDrawer {{
        background-color: {t.sidebar_bg};
        border-left: 1px solid {t.border};
    }}
    #DiffEditor {{
        background-color: #141416;
        border: 1px solid {t.border};
        border-radius: 8px;
        color: {t.text_body};
        font-family: {t.font_mono};
        font-size: 12px;
        padding: 6px;
    }}

    /* 菜单与下拉框 */
    QMenu {{
        background-color: {t.surface_elevated};
        border: 1px solid {t.border_strong};
        border-radius: 9px;
        padding: 5px;
    }}
    QMenu::item {{
        padding: 6px 12px;
        border-radius: 6px;
        color: {t.text_primary};
        font-size: 12.5px;
    }}
    QMenu::item:selected {{
        background-color: {t.accent};
        color: #FFFFFF;
    }}
    QMenu::separator {{
        height: 1px;
        background-color: {t.border_strong};
        margin: 4px 6px;
    }}

    /* 侧栏底部设置入口 */
    #SidebarFooter {{
        border-top: 1px solid {t.border};
        padding-top: 6px;
    }}
    #SidebarSettingsBtn {{
        background: transparent;
        color: {t.text_secondary};
        border: 1px solid transparent;
        border-radius: 8px;
        padding: 6px 10px;
        font-size: 12.5px;
        text-align: left;
    }}
    #SidebarSettingsBtn:hover {{
        background-color: {t.hover_bg};
        color: {t.text_primary};
    }}

    /* 原生 macOS 风格设置弹窗与表单控件 */
    QTabWidget::pane {{
        border: 1px solid {t.border};
        border-radius: 10px;
        background-color: {t.surface_bg};
        top: -1px;
    }}
    QTabBar::tab {{
        background: transparent;
        color: {t.text_secondary};
        padding: 7px 14px;
        margin-right: 4px;
        border-top-left-radius: 7px;
        border-top-right-radius: 7px;
        font-size: 12.5px;
    }}
    QTabBar::tab:selected {{
        background-color: {t.surface_bg};
        color: {t.text_primary};
        border: 1px solid {t.border};
        border-bottom: none;
        font-weight: 600;
    }}
    QTabBar::tab:hover:!selected {{
        color: {t.text_primary};
        background-color: {t.hover_bg};
    }}
    QDialog QLineEdit, QDialog QComboBox, QDialog QSpinBox {{
        background-color: {t.canvas_bg};
        color: {t.text_primary};
        border: 1px solid {t.border_strong};
        border-radius: 7px;
        padding: 5px 9px;
        font-size: 12.5px;
    }}
    QDialog QLineEdit:focus, QDialog QComboBox:focus, QDialog QSpinBox:focus {{
        border-color: {t.accent};
    }}
    QDialog QLineEdit:disabled, QDialog QComboBox:disabled, QDialog QSpinBox:disabled {{
        color: {t.text_tertiary};
        background-color: #1A1A1C;
    }}
    QTableWidget {{
        background-color: {t.canvas_bg};
        alternate-background-color: #202023;
        color: {t.text_primary};
        gridline-color: {t.border};
        border: 1px solid {t.border};
        border-radius: 8px;
        selection-background-color: {t.accent_surface};
    }}
    QHeaderView::section {{
        background-color: {t.surface_elevated};
        color: {t.text_secondary};
        border: none;
        border-bottom: 1px solid {t.border};
        padding: 5px 8px;
        font-size: 11.5px;
        font-weight: 600;
    }}
    QCheckBox {{
        color: {t.text_body};
        spacing: 6px;
    }}
    QPushButton[variant="primary"] {{
        background-color: {t.accent};
        color: #FFFFFF;
        border: none;
        border-radius: 7px;
        padding: 5px 13px;
        font-size: 12.5px;
        font-weight: 600;
    }}
    QPushButton[variant="primary"]:hover:enabled {{
        background-color: {t.accent_hover};
    }}
    QPushButton[variant="primary"]:disabled {{
        background-color: #2E3440;
        color: {t.text_tertiary};
    }}

    /* 上下文用量浮层 */
    #UsagePopup {{
        background-color: {t.surface_elevated};
        border: 1px solid {t.border_strong};
        border-radius: 10px;
    }}
    #UsagePopup QProgressBar {{
        background-color: {t.canvas_bg};
        border: 1px solid {t.border};
        border-radius: 4px;
        height: 7px;
        text-align: center;
    }}
    #UsagePopup QProgressBar::chunk {{
        background-color: {t.accent};
        border-radius: 3px;
    }}
    """
