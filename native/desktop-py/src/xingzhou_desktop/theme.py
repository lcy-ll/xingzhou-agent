"""原生 macOS 极简深色主题、2x SVG 图标与时间格式化工具。"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from PySide6.QtCore import QByteArray, QRectF, Qt
from PySide6.QtGui import QIcon, QPainter, QPixmap
from PySide6.QtSvg import QSvgRenderer


@dataclass(frozen=True)
class ThemeTokens:
    """参照 macOS Sequoia / HIG 深色层级的克制配色令牌。"""

    sidebar_bg: str = "#141416"
    canvas_bg: str = "#1B1B1E"
    surface_bg: str = "#232327"
    surface_elevated: str = "#2A2A30"
    hover_bg: str = "#2B2B31"
    active_bg: str = "#323239"
    border: str = "#28282E"
    border_strong: str = "#383840"
    text_primary: str = "#F5F5F7"
    text_body: str = "#E6E6EB"
    text_secondary: str = "#9A9AA3"
    text_tertiary: str = "#6B6B73"
    accent: str = "#0A84FF"
    accent_hover: str = "#2894FF"
    accent_surface: str = "#164887"
    green: str = "#32D74B"
    amber: str = "#FF9F0A"
    red: str = "#FF453A"
    font_ui: str = '"PingFang SC", "SF Pro Text", "Helvetica Neue"'
    font_mono: str = '"SF Mono", "Menlo", "Monaco"'


TOKENS = ThemeTokens()

# 简洁细线 SVG 图标（20x20 视口），Retina 2x 渲染保证锐利。
_ICON_PATHS: dict[str, str] = {
    "new_chat": '<rect x="3.5" y="3.5" width="13" height="13" rx="3.4"/><path d="M10 7v6M7 10h6"/>',
    "folder": '<path d="M2.8 6.2a1.8 1.8 0 0 1 1.8-1.8h3.4l1.5 1.8h5.9a1.8 1.8 0 0 1 1.8 1.8v6.2a1.8 1.8 0 0 1-1.8 1.8H4.6a1.8 1.8 0 0 1-1.8-1.8V6.2z"/>',
    "chat": '<path d="M4.5 4.8h11a2 2 0 0 1 2 2v5.4a2 2 0 0 1-2 2H9l-3.2 2.4v-2.4H4.5a2 2 0 0 1-2-2V6.8a2 2 0 0 1 2-2z"/>',
    "image": '<rect x="3" y="4" width="14" height="12" rx="2.4"/><circle cx="7.4" cy="8.2" r="1.2"/><path d="M4.2 14l3.8-3.6 2.7 2.5 2-1.8 3.1 2.9"/>',
    "send": '<path d="M10 15.2V5.0M5.8 9.1L10 4.8l4.2 4.3"/>',
    "stop": '<rect x="6" y="6" width="8" height="8" rx="1.8" fill="currentColor" stroke="none"/>',
    "review": '<rect x="3" y="4" width="14" height="12" rx="2.4"/><path d="M11.8 4v12"/>',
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
    "cpu": '<rect x="5.5" y="5.5" width="9" height="9" rx="2"/><path d="M8 3.2v2.3M12 3.2v2.3M8 14.5v2.3M12 14.5v2.3M3.2 8h2.3M3.2 12h2.3M14.5 8h2.3M14.5 12h2.3"/>',
    "globe": '<circle cx="10" cy="10" r="6.8"/><path d="M3.4 10h13.2M10 3.2a10 10 0 0 1 0 13.6M10 3.2a10 10 0 0 0 0 13.6"/>',
    "sliders": '<path d="M4 6h12M4 10h12M4 14h12"/><circle cx="7.5" cy="6" r="1.5" fill="#141416"/><circle cx="12.5" cy="10" r="1.5" fill="#141416"/><circle cx="8.5" cy="14" r="1.5" fill="#141416"/>',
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
    """生成原生 macOS 极简深色样式表。"""
    t = TOKENS
    assets_dir = Path(__file__).resolve().parent / "assets"
    check_svg = (assets_dir / "check.svg").as_posix()
    chevron_svg = (assets_dir / "chevron_down.svg").as_posix()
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
    QLabel {{
        background: transparent;
    }}
    QSplitter::handle {{
        background-color: {t.border};
    }}
    QSplitter::handle:horizontal {{
        width: 1px;
    }}
    QScrollBar:vertical {{
        background: transparent;
        width: 7px;
        margin: 4px 1px;
    }}
    QScrollBar::handle:vertical {{
        background: #3A3A42;
        border-radius: 3px;
        min-height: 28px;
    }}
    QScrollBar::handle:vertical:hover {{
        background: #52525C;
    }}
    QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical,
    QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical {{
        background: transparent;
        height: 0px;
    }}
    QScrollBar:horizontal {{
        background: transparent;
        height: 7px;
        margin: 1px 4px;
    }}
    QScrollBar::handle:horizontal {{
        background: #3A3A42;
        border-radius: 3px;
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
    }}
    #ModeBadge {{
        font-size: 10.5px;
        color: {t.text_tertiary};
        background-color: #1E1E22;
        border-radius: 6px;
        padding: 2px 7px;
    }}
    #PrimaryActionBtn {{
        background-color: #212126;
        color: {t.text_primary};
        border: 1px solid #2D2D34;
        border-radius: 9px;
        padding: 7px 11px;
        font-size: 13px;
        font-weight: 500;
        text-align: left;
    }}
    #PrimaryActionBtn:hover {{
        background-color: #2A2A31;
        border-color: #3A3A44;
    }}
    #SidebarSearch {{
        background-color: #1C1C20;
        color: {t.text_primary};
        border: 1px solid #26262C;
        border-radius: 8px;
        padding: 6px 10px;
        font-size: 12px;
    }}
    #SidebarSearch:focus {{
        border-color: {t.accent};
        background-color: #202026;
    }}
    #SidebarSectionTitle {{
        color: {t.text_tertiary};
        font-size: 11px;
        font-weight: 600;
        padding: 6px 6px 2px 6px;
    }}
    #SessionList {{
        background: transparent;
        border: none;
        outline: none;
    }}
    #SidebarFooter {{
        border-top: 1px solid {t.border};
        padding-top: 6px;
    }}
    #SidebarSettingsBtn {{
        background: transparent;
        color: {t.text_secondary};
        border: none;
        border-radius: 8px;
        padding: 7px 10px;
        font-size: 12.5px;
        text-align: left;
    }}
    #SidebarSettingsBtn:hover {{
        background-color: {t.hover_bg};
        color: {t.text_primary};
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
        font-size: 11.5px;
        color: {t.text_secondary};
        background-color: #242429;
        border: 1px solid #303038;
        border-radius: 7px;
        padding: 3px 9px;
    }}
    #StatusPill {{
        font-size: 11px;
        font-weight: 500;
        color: {t.text_secondary};
        padding: 3px 9px;
        border-radius: 10px;
        background-color: #242429;
    }}
    #StatusPill[state="running"], #StatusPill[state="queued"] {{
        color: #6BB6FF;
        background-color: #142B47;
    }}
    #StatusPill[state="completed"] {{
        color: #6EE787;
        background-color: #152E1E;
    }}
    #StatusPill[state="failed"], #StatusPill[state="cancelled"] {{
        color: #FF8A80;
        background-color: #361A1B;
    }}
    #StatusPill[state="interrupted"] {{
        color: #FFB84D;
        background-color: #352712;
    }}

    /* 通用轻按钮 */
    QPushButton[variant="ghost"] {{
        background: transparent;
        color: {t.text_secondary};
        border: none;
        border-radius: 7px;
        padding: 5px 9px;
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
        background-color: #26262C;
        color: {t.text_primary};
        border: 1px solid #36363F;
        border-radius: 8px;
        padding: 5px 11px;
        font-size: 12px;
    }}
    QPushButton[variant="outline"]:hover:enabled {{
        background-color: #2F2F37;
        border-color: #494954;
    }}
    QPushButton[variant="primary"] {{
        background-color: {t.accent};
        color: #FFFFFF;
        border: none;
        border-radius: 8px;
        padding: 6px 14px;
        font-size: 12.5px;
        font-weight: 600;
    }}
    QPushButton[variant="primary"]:hover:enabled {{
        background-color: {t.accent_hover};
    }}
    QPushButton[variant="primary"]:disabled {{
        background-color: #2B3442;
        color: {t.text_tertiary};
    }}
    QPushButton[variant="danger"] {{
        background-color: transparent;
        color: #FF6B63;
        border: 1px solid #4F2627;
        border-radius: 8px;
        padding: 5px 11px;
        font-size: 12px;
    }}
    QPushButton[variant="danger"]:hover:enabled {{
        background-color: #36191A;
    }}
    QPushButton[variant="danger"]:disabled {{
        color: #6A4848;
        border-color: #342223;
    }}

    /* 提示条 */
    #NoticeBanner {{
        border-radius: 9px;
        padding: 7px 12px;
        font-size: 12px;
    }}
    #NoticeBanner[level="info"] {{
        background-color: #162B45;
        border: 1px solid #234770;
        color: #D7E8FF;
    }}
    #NoticeBanner[level="warn"] {{
        background-color: #332713;
        border: 1px solid #54411E;
        color: #FFE3B3;
    }}
    #NoticeBanner[level="error"] {{
        background-color: #381B1C;
        border: 1px solid #5C2B2D;
        color: #FFD2CF;
    }}

    /* 对话区 */
    #ThreadScroll, #ThreadViewport {{
        background-color: {t.canvas_bg};
        border: none;
    }}
    #UserBubble {{
        background-color: {t.accent_surface};
        border: 1px solid #2461AD;
        border-radius: 16px;
    }}
    #UserText {{
        background: transparent;
        color: #FFFFFF;
        font-size: {ui_font_size + 0.5}px;
    }}
    #ToolStatusPill {{
        background-color: {t.surface_bg};
        border: 1px solid {t.border_strong};
        border-radius: 8px;
        padding: 5px 11px;
        color: {t.text_secondary};
        font-size: 12px;
    }}
    #CodeBlockFrame {{
        background-color: #141417;
        border: 1px solid {t.border_strong};
        border-radius: 10px;
    }}
    #CodeBlockHeader {{
        background-color: #1D1D22;
        border-bottom: 1px solid {t.border};
        border-top-left-radius: 9px;
        border-top-right-radius: 9px;
    }}
    #CodeBlockLang {{
        color: {t.text_secondary};
        font-family: {t.font_mono};
        font-size: 11px;
    }}
    #CodeBlockEditor {{
        background: transparent;
        border: none;
        color: #ECECF2;
        font-family: {t.font_mono};
        font-size: 12px;
        padding: 9px 11px;
    }}

    /* 产物与来源芯片 */
    QPushButton[variant="chip"] {{
        background-color: #242429;
        color: #6BB4FF;
        border: 1px solid #35353E;
        border-radius: 8px;
        padding: 4px 10px;
        font-family: {t.font_mono};
        font-size: 11.5px;
    }}
    QPushButton[variant="chip"]:hover {{
        background-color: #2D2D34;
        border-color: #4A4A56;
    }}
    QPushButton[variant="source-chip"] {{
        background-color: #242429;
        color: {t.text_body};
        border: 1px solid #35353E;
        border-radius: 8px;
        padding: 4px 10px;
        font-size: 11.5px;
    }}
    QPushButton[variant="source-chip"]:hover {{
        background-color: #2D2D34;
        color: {t.text_primary};
    }}

    /* 底部悬浮输入框 */
    #ComposerCard {{
        background-color: {t.surface_bg};
        border: 1px solid #33333B;
        border-radius: 16px;
    }}
    #ComposerInput {{
        background: transparent;
        border: none;
        color: {t.text_primary};
        font-size: {ui_font_size + 0.5}px;
        selection-background-color: {t.accent};
    }}
    #ComposerPillBtn {{
        background-color: #2B2B31;
        color: {t.text_body};
        border: 1px solid #383842;
        border-radius: 8px;
        padding: 4px 10px;
        font-size: 12px;
    }}
    #ComposerPillBtn:hover {{
        background-color: #34343C;
        color: {t.text_primary};
    }}
    #SendButton {{
        background-color: {t.accent};
        color: #FFFFFF;
        border: none;
        border-radius: 9px;
        padding: 6px 14px;
        font-weight: 600;
        font-size: 12.5px;
    }}
    #SendButton:hover:enabled {{
        background-color: {t.accent_hover};
    }}
    #SendButton:disabled {{
        background-color: #2A313D;
        color: #6E7685;
    }}
    #StopButton {{
        background-color: #422021;
        color: #FFB4AE;
        border: 1px solid #632F31;
        border-radius: 9px;
        padding: 6px 14px;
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
        border-radius: 10px;
        padding: 8px 10px;
    }}

    /* 右侧代码审查抽屉 */
    #ReviewDrawer {{
        background-color: {t.sidebar_bg};
        border-left: 1px solid {t.border};
    }}
    #DiffEditor {{
        background-color: #141417;
        border: 1px solid {t.border};
        border-radius: 9px;
        color: {t.text_body};
        font-family: {t.font_mono};
        font-size: 12px;
        padding: 7px;
    }}

    /* 原生 macOS 双栏设置弹窗 */
    #SettingsSidebar {{
        background-color: {t.sidebar_bg};
        border-right: 1px solid {t.border};
    }}
    #SettingsTitle {{
        font-size: 16px;
        font-weight: 600;
        color: {t.text_primary};
        padding: 4px 8px 10px 8px;
    }}
    QPushButton[settingsNav="true"] {{
        background: transparent;
        color: {t.text_secondary};
        border: none;
        border-radius: 8px;
        padding: 8px 11px;
        font-size: 13px;
        text-align: left;
    }}
    QPushButton[settingsNav="true"]:hover {{
        background-color: #212126;
        color: {t.text_primary};
    }}
    QPushButton[settingsNav="true"][active="true"] {{
        background-color: #2B2B33;
        color: {t.text_primary};
        font-weight: 600;
    }}
    #SettingsCard {{
        background-color: {t.surface_bg};
        border: 1px solid {t.border};
        border-radius: 11px;
    }}
    #SettingsSectionTitle {{
        font-size: 15px;
        font-weight: 600;
        color: {t.text_primary};
    }}
    #SettingsHint {{
        font-size: 12px;
        color: {t.text_secondary};
    }}

    /* 统一深色表单控件（消除默认白框与黑箭头） */
    QDialog QLineEdit, QDialog QComboBox, QDialog QSpinBox {{
        background-color: #19191D;
        color: {t.text_primary};
        border: 1px solid #32323A;
        border-radius: 8px;
        padding: 6px 10px;
        min-height: 20px;
        font-size: 12.5px;
    }}
    QDialog QLineEdit:focus, QDialog QComboBox:focus, QDialog QSpinBox:focus {{
        border-color: {t.accent};
    }}
    QDialog QLineEdit:disabled, QDialog QComboBox:disabled, QDialog QSpinBox:disabled {{
        color: {t.text_tertiary};
        background-color: #17171A;
        border-color: #25252A;
    }}
    QComboBox::drop-down {{
        subcontrol-origin: padding;
        subcontrol-position: top right;
        width: 24px;
        border: none;
        background: transparent;
    }}
    QComboBox::down-arrow {{
        image: url("{chevron_svg}");
        width: 12px;
        height: 12px;
        margin-right: 6px;
    }}
    QComboBox QAbstractItemView {{
        background-color: {t.surface_elevated};
        color: {t.text_primary};
        border: 1px solid {t.border_strong};
        border-radius: 8px;
        selection-background-color: {t.accent};
        outline: none;
        padding: 4px;
    }}
    QSpinBox::up-button, QSpinBox::down-button {{
        background: transparent;
        border: none;
        width: 18px;
    }}
    QCheckBox {{
        color: {t.text_body};
        spacing: 8px;
        font-size: 12.5px;
    }}
    QCheckBox::indicator {{
        width: 16px;
        height: 16px;
        border-radius: 4px;
        border: 1px solid #484854;
        background-color: #1B1B20;
    }}
    QCheckBox::indicator:hover {{
        border-color: {t.accent};
    }}
    QCheckBox::indicator:checked {{
        background-color: {t.accent};
        border-color: {t.accent};
        image: url("{check_svg}");
    }}
    QTableWidget {{
        background-color: #18181C;
        alternate-background-color: #1E1E23;
        color: {t.text_primary};
        gridline-color: #26262C;
        border: 1px solid #2E2E36;
        border-radius: 9px;
        selection-background-color: #1E3A5F;
    }}
    QTableWidget::item {{
        padding: 4px 8px;
    }}
    QHeaderView::section {{
        background-color: #232329;
        color: {t.text_secondary};
        border: none;
        border-bottom: 1px solid #2E2E36;
        padding: 6px 8px;
        font-size: 11.5px;
        font-weight: 600;
    }}

    /* 上下文用量浮层 */
    #UsagePopup {{
        background-color: {t.surface_elevated};
        border: 1px solid {t.border_strong};
        border-radius: 11px;
    }}
    #UsagePopup QProgressBar {{
        background-color: {t.canvas_bg};
        border: 1px solid {t.border};
        border-radius: 4px;
        height: 6px;
        text-align: center;
    }}
    #UsagePopup QProgressBar::chunk {{
        background-color: {t.accent};
        border-radius: 3px;
    }}

    /* 菜单 */
    QMenu {{
        background-color: {t.surface_elevated};
        border: 1px solid {t.border_strong};
        border-radius: 10px;
        padding: 5px;
    }}
    QMenu::item {{
        padding: 6px 14px;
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
    """
