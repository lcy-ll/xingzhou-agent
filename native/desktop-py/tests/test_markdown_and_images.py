"""Markdown 分块流式渲染、图片魔数校验与输入框贴图/IME 单元测试。"""

from __future__ import annotations

from pathlib import Path

from PySide6.QtCore import QMimeData, Qt, QUrl
from PySide6.QtGui import QGuiApplication, QImage, QInputMethodEvent, QKeyEvent

from xingzhou_desktop.engine.image_loader import detect_image_media_type, validate_image_bytes
from xingzhou_desktop.ui.chat.composer import ComposerTextEdit
from xingzhou_desktop.ui.chat.markdown_view import CodeBlockWidget, MarkdownMessageWidget, split_markdown_blocks

from conftest import make_png_bytes


def test_markdown_streaming_freezes_completed_blocks_and_copies_code(qapp) -> None:
    source = (
        "## 结论\n\n"
        "**生成的文件：`三字经.docx`**，脚本为 `make_sanzijing_docx.mjs`。\n\n"
        "```python\n"
        "print('hello')\n"
        "```\n\n"
        "第一段尾注"
    )
    blocks = split_markdown_blocks(source)
    assert [b.kind for b in blocks] == ["prose", "code", "prose"]
    assert blocks[1].lang == "python"
    assert blocks[1].content == "print('hello')"

    widget = MarkdownMessageWidget()
    widget.set_markdown(source)
    first_prose = widget._widgets[0]
    code_widget = widget._widgets[1]
    assert isinstance(code_widget, CodeBlockWidget)

    # 尾部继续流式增长时，前置已稳定的段落与代码块控件应原地保留不重建。
    widget.set_markdown(source + "，继续补充内容。")
    assert widget._widgets[0] is first_prose
    assert widget._widgets[1] is code_widget

    # 代码块一键复制写入系统剪贴板。
    code_widget._copy_code()
    assert QGuiApplication.clipboard().text() == "print('hello')"
    widget.deleteLater()


def test_markdown_handles_unclosed_streaming_fence() -> None:
    blocks = split_markdown_blocks("说明文字\n```go\nfmt.Println(1)")
    assert len(blocks) == 2
    assert blocks[1].kind == "code"
    assert blocks[1].lang == "go"
    assert blocks[1].content == "fmt.Println(1)"


def test_image_validation_magic_and_size() -> None:
    png = make_png_bytes()
    assert detect_image_media_type(png) == "image/png"
    media, err = validate_image_bytes(png)
    assert media == "image/png" and err is None

    media_bad, err_bad = validate_image_bytes(b"not-an-image-at-all")
    assert media_bad is None and err_bad is not None

    media_big, err_big = validate_image_bytes(png + b"0" * (3 * 1024 * 1024), max_bytes=3 * 1024 * 1024)
    assert media_big is None and "3 MiB" in (err_big or "")


def test_composer_paste_image_file_and_ime_safe_enter(qapp, tmp_path: Path) -> None:
    editor = ComposerTextEdit()
    pasted = []
    sent = []
    editor.image_pasted.connect(pasted.append)
    editor.send_triggered.connect(lambda: sent.append(True))

    # 1. 从本地文件 URL 粘贴应保留原始字节。
    raw_png = make_png_bytes(8, 8)
    img_file = tmp_path / "shot.png"
    img_file.write_bytes(raw_png)
    mime_url = QMimeData()
    mime_url.setUrls([QUrl.fromLocalFile(str(img_file))])
    editor.insertFromMimeData(mime_url)
    assert len(pasted) == 1
    assert pasted[0].raw_bytes == raw_png
    assert pasted[0].media_type == "image/png"

    # 2. 从内存 QImage（如 macOS 截屏）粘贴应自动编码为合法 PNG。
    mime_img = QMimeData()
    qimg = QImage(6, 6, QImage.Format.Format_RGB32)
    qimg.fill(Qt.GlobalColor.blue)
    mime_img.setImageData(qimg)
    editor.insertFromMimeData(mime_img)
    assert len(pasted) == 2
    assert detect_image_media_type(pasted[1].raw_bytes) == "image/png"

    # 3. 中文输入法 preedit 选字期间按回车不得触发发送。
    editor.inputMethodEvent(QInputMethodEvent("nihao", []))
    editor.keyPressEvent(QKeyEvent(QKeyEvent.Type.KeyPress, Qt.Key.Key_Return, Qt.KeyboardModifier.NoModifier))
    assert sent == []

    # 上屏（preedit 清空）后按回车正常发送。
    editor.inputMethodEvent(QInputMethodEvent("", []))
    editor.keyPressEvent(QKeyEvent(QKeyEvent.Type.KeyPress, Qt.Key.Key_Return, Qt.KeyboardModifier.NoModifier))
    assert sent == [True]
    editor.deleteLater()
