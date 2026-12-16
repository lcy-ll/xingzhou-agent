"""分块 Markdown 渲染器与独立代码块控件。

架构要点：
1. 使用 markdown-it-py 将正文拆分为「富文本段落块」与「围栏代码块」，不使用 QtWebEngine。
2. 流式输出时冻结前置已闭合块，只增量更新最后一个活跃块，避免整条消息反复重排与闪烁。
3. 代码块自带语言标签与一键复制按钮；正文支持文本拖选与安全链接打开。
"""

from __future__ import annotations

from dataclasses import dataclass
import html
import re

from markdown_it import MarkdownIt
from PySide6.QtCore import Qt, QTimer, QUrl
from PySide6.QtGui import QDesktopServices, QFontMetricsF, QGuiApplication, QResizeEvent, QTextOption
from PySide6.QtWidgets import (
    QFrame,
    QHBoxLayout,
    QLabel,
    QPlainTextEdit,
    QPushButton,
    QSizePolicy,
    QTextBrowser,
    QVBoxLayout,
    QWidget,
)

from ...theme import TOKENS

_MD = MarkdownIt("gfm-like", {"html": False, "breaks": True, "linkify": False}).enable("table").enable("strikethrough")

# 匹配围栏代码块的开启行（允许 0-3 个前导空格与 ``` 或 ~~~）。
_FENCE_OPEN_RE = re.compile(r"^ {0,3}(`{3,}|~{3,})([^\n]*)$")

_PROSE_CSS = f"""
body {{
    color: {TOKENS.text_body};
    font-family: {TOKENS.font_ui};
    font-size: 13.5px;
    line-height: 1.65;
    margin: 0;
    padding: 0;
}}
p {{ margin: 0 0 8px 0; }}
h1, h2, h3, h4 {{
    color: {TOKENS.text_primary};
    font-weight: 600;
    margin: 10px 0 6px 0;
}}
h1 {{ font-size: 17px; }}
h2 {{ font-size: 15.5px; }}
h3 {{ font-size: 14.5px; }}
strong {{ color: {TOKENS.text_primary}; font-weight: 600; }}
code {{
    font-family: {TOKENS.font_mono};
    font-size: 12px;
    color: #F2F2F7;
    background-color: #2B2B30;
    padding: 1px 4px;
}}
a {{ color: #5AC8FA; text-decoration: none; }}
ul, ol {{ margin: 4px 0 8px 0; padding-left: 20px; }}
li {{ margin: 2px 0; }}
blockquote {{
    margin: 6px 0;
    padding: 4px 10px;
    border-left: 3px solid #484852;
    background-color: #222226;
    color: {TOKENS.text_secondary};
}}
table {{
    border-collapse: collapse;
    margin: 6px 0;
}}
th, td {{
    border: 1px solid {TOKENS.border_strong};
    padding: 5px 9px;
}}
th {{
    background-color: {TOKENS.surface_bg};
    color: {TOKENS.text_primary};
    font-weight: 600;
}}
hr {{
    border: none;
    border-top: 1px solid {TOKENS.border_strong};
    margin: 8px 0;
}}
"""


@dataclass(frozen=True)
class MarkdownBlock:
    kind: str  # "prose" | "code"
    content: str
    lang: str = ""


def split_markdown_blocks(source: str) -> list[MarkdownBlock]:
    """按围栏代码块切分 Markdown，兼容流式输出中尚未闭合的代码块。"""
    if not source:
        return []
    lines = source.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    blocks: list[MarkdownBlock] = []
    prose_lines: list[str] = []
    i = 0

    def flush_prose() -> None:
        text = "\n".join(prose_lines).strip()
        prose_lines.clear()
        if text:
            blocks.append(MarkdownBlock(kind="prose", content=text))

    while i < len(lines):
        line = lines[i]
        match = _FENCE_OPEN_RE.match(line)
        if match:
            flush_prose()
            marker = match.group(1)
            lang = match.group(2).strip().split()[0] if match.group(2).strip() else ""
            close_re = re.compile(rf"^ {{0,3}}{re.escape(marker[0])}{{{len(marker)},}}[ \t]*$")
            code_lines: list[str] = []
            i += 1
            while i < len(lines) and not close_re.match(lines[i]):
                code_lines.append(lines[i])
                i += 1
            if i < len(lines):
                i += 1
            blocks.append(MarkdownBlock(kind="code", content="\n".join(code_lines), lang=lang))
            continue

        prose_lines.append(line)
        i += 1

    flush_prose()
    return blocks


def render_prose_html(markdown_text: str) -> str:
    """将安全 Markdown 段落转为带内联暗色样式的 HTML 片段。"""
    body = _MD.render(markdown_text)
    return f"<html><head><style>{_PROSE_CSS}</style></head><body>{body}</body></html>"


def _is_safe_url(url: QUrl) -> bool:
    return url.isValid() and url.scheme().lower() in ("http", "https", "mailto")


class AutoHeightTextView(QTextBrowser):
    """无滚动条、随容器宽度精确计算高度的只读富文本控件。"""

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setReadOnly(True)
        self.setFrameShape(QFrame.Shape.NoFrame)
        self.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAlwaysOff)
        self.setOpenExternalLinks(False)
        self.setOpenLinks(False)
        self.viewport().setAutoFillBackground(False)
        self.setStyleSheet("QTextBrowser { background: transparent; border: none; padding: 0; }")
        self.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Fixed)
        self.document().setDocumentMargin(0)
        self.anchorClicked.connect(self._on_anchor_clicked)
        self._raw_markdown = ""
        self._last_layout_width = -1

    def set_markdown_prose(self, markdown_text: str) -> None:
        if markdown_text == self._raw_markdown:
            return
        self._raw_markdown = markdown_text
        self.setHtml(render_prose_html(markdown_text))
        self._last_layout_width = -1
        self._update_height()

    def resizeEvent(self, event: QResizeEvent) -> None:
        super().resizeEvent(event)
        self._update_height()

    def _update_height(self) -> None:
        width = max(120, self.viewport().width())
        if width == self._last_layout_width:
            return
        self._last_layout_width = width
        doc = self.document()
        doc.setTextWidth(width)
        doc_height = int(doc.size().height())
        self.setFixedHeight(max(20, doc_height + 4))

    def _on_anchor_clicked(self, url: QUrl) -> None:
        if _is_safe_url(url):
            QDesktopServices.openUrl(url)


class CodeBlockWidget(QFrame):
    """独立围栏代码块卡片：带语言栏、一键复制和横向滚动。"""

    def __init__(self, lang: str, code: str, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setObjectName("CodeBlockFrame")
        self._code = ""
        self._lang = ""

        layout = QVBoxLayout(self)
        layout.setContentsMargins(0, 0, 0, 0)
        layout.setSpacing(0)

        header = QWidget(self)
        header.setObjectName("CodeBlockHeader")
        header_layout = QHBoxLayout(header)
        header_layout.setContentsMargins(11, 5, 8, 5)
        header_layout.setSpacing(8)

        self._lang_label = QLabel(header)
        self._lang_label.setObjectName("CodeBlockLang")
        header_layout.addWidget(self._lang_label)
        header_layout.addStretch(1)

        self._copy_btn = QPushButton("复制", header)
        self._copy_btn.setProperty("variant", "ghost")
        self._copy_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._copy_btn.clicked.connect(self._copy_code)
        header_layout.addWidget(self._copy_btn)
        layout.addWidget(header)

        self._editor = QPlainTextEdit(self)
        self._editor.setObjectName("CodeBlockEditor")
        self._editor.setReadOnly(True)
        self._editor.setWordWrapMode(QTextOption.WrapMode.NoWrap)
        self._editor.setVerticalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAsNeeded)
        self._editor.setHorizontalScrollBarPolicy(Qt.ScrollBarPolicy.ScrollBarAsNeeded)
        self._editor.setSizePolicy(QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Fixed)
        layout.addWidget(self._editor)

        self._reset_timer = QTimer(self)
        self._reset_timer.setSingleShot(True)
        self._reset_timer.setInterval(1500)
        self._reset_timer.timeout.connect(lambda: self._copy_btn.setText("复制"))

        self.set_code(lang, code)

    @property
    def code_text(self) -> str:
        return self._code

    def set_code(self, lang: str, code: str) -> None:
        if lang != self._lang:
            self._lang = lang
            self._lang_label.setText(lang or "code")
        if code != self._code:
            self._code = code
            self._editor.setPlainText(code)
            line_count = max(1, code.count("\n") + 1)
            line_height = int(QFontMetricsF(self._editor.font()).lineSpacing()) + 2
            # 最高 360px，短代码块隐藏纵向滚动条，超长代码内部可滚动。
            raw_height = line_count * line_height + 28
            desired = min(360, max(44, raw_height))
            self._editor.setVerticalScrollBarPolicy(
                Qt.ScrollBarPolicy.ScrollBarAsNeeded if raw_height > 360 else Qt.ScrollBarPolicy.ScrollBarAlwaysOff
            )
            self._editor.setFixedHeight(desired)

    def _copy_code(self) -> None:
        clipboard = QGuiApplication.clipboard()
        if clipboard is not None:
            clipboard.setText(self._code)
        self._copy_btn.setText("已复制")
        self._reset_timer.start()


class MarkdownMessageWidget(QWidget):
    """按块增量刷新的助手 Markdown 正文容器。"""

    def __init__(self, text: str = "", parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self._layout = QVBoxLayout(self)
        self._layout.setContentsMargins(0, 0, 0, 0)
        self._layout.setSpacing(8)
        self._blocks: list[MarkdownBlock] = []
        self._widgets: list[QWidget] = []
        self._raw_text = ""
        if text:
            self.set_markdown(text)

    @property
    def raw_text(self) -> str:
        return self._raw_text

    def set_markdown(self, text: str) -> None:
        """只更新发生变化的尾部块，冻结已稳定的前置块以保证流式流畅度。"""
        if text == self._raw_text and self._widgets:
            return
        self._raw_text = text
        next_blocks = split_markdown_blocks(text)

        # 计算公共稳定前缀，跳过已渲染且未变更的前置块。
        common = 0
        limit = min(len(self._blocks), len(next_blocks))
        while common < limit and self._blocks[common] == next_blocks[common]:
            common += 1

        # 如果仅尾部块内容增长且类型相同，直接原地刷新该控件，避免重建抖动。
        if (
            common == len(self._blocks) - 1
            and len(next_blocks) >= len(self._blocks)
            and self._blocks[common].kind == next_blocks[common].kind
        ):
            self._update_block_widget(self._widgets[common], next_blocks[common])
            common += 1

        # 移除多余的旧尾部控件。
        while len(self._widgets) > common:
            widget = self._widgets.pop()
            self._layout.removeWidget(widget)
            widget.deleteLater()

        # 追加新增块控件。
        for block in next_blocks[common:]:
            widget = self._create_block_widget(block)
            self._widgets.append(widget)
            self._layout.addWidget(widget)

        self._blocks = next_blocks

    def _create_block_widget(self, block: MarkdownBlock) -> QWidget:
        if block.kind == "code":
            return CodeBlockWidget(block.lang, block.content, self)
        view = AutoHeightTextView(self)
        view.set_markdown_prose(block.content)
        return view

    @staticmethod
    def _update_block_widget(widget: QWidget, block: MarkdownBlock) -> None:
        if block.kind == "code" and isinstance(widget, CodeBlockWidget):
            widget.set_code(block.lang, block.content)
        elif block.kind == "prose" and isinstance(widget, AutoHeightTextView):
            widget.set_markdown_prose(block.content)


def plain_excerpt(text: str, limit: int = 80) -> str:
    """将 Markdown 正文压缩成单行预览（用于轮次导航悬停提示）。"""
    compact = " ".join(html.unescape(text).split())
    return compact if len(compact) <= limit else f"{compact[:limit]}…"
