"""原生 macOS 风格设置弹窗：模型提供商（钥匙串）、联网搜索与常规显示。

密钥只暂存在密码输入框与当次协议请求中，持久化由 Go 引擎写入 macOS 系统钥匙串。
"""

from __future__ import annotations

import uuid

from PySide6.QtCore import Qt, Signal
from PySide6.QtWidgets import (
    QCheckBox,
    QComboBox,
    QDialog,
    QFormLayout,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPushButton,
    QSpinBox,
    QTableWidget,
    QTableWidgetItem,
    QTabWidget,
    QVBoxLayout,
    QWidget,
)

from ..theme import TOKENS, svg_icon

FONT_SIZE_CHOICES: tuple[tuple[str, int], ...] = (
    ("紧凑（12 px）", 12),
    ("标准（13 px）", 13),
    ("舒适（14 px）", 14),
)

CONTENT_WIDTH_CHOICES: tuple[tuple[str, int], ...] = (
    ("标准阅读列（740 px）", 740),
    ("宽屏阅读列（880 px）", 880),
)


class SettingsDialog(QDialog):
    """设置弹窗：统一承载提供商模型、联网搜索与常规显示设置。"""

    requested = Signal(str, object)
    appearance_changed = Signal(int, int)  # ui_font_size, content_width

    def __init__(
        self,
        parent: QWidget | None = None,
        *,
        ui_font_size: int = 13,
        content_width: int = 740,
        provider_settings_enabled: bool = True,
    ) -> None:
        super().__init__(parent)
        self.setWindowTitle("设置")
        self.resize(740, 540)
        self._providers: dict[str, dict] = {}
        self._current_id = ""
        self._keychain = False
        self._provider_settings_enabled = provider_settings_enabled
        self._key_visible = False

        layout = QVBoxLayout(self)
        layout.setContentsMargins(16, 14, 16, 14)
        layout.setSpacing(12)

        self.tabs = QTabWidget(self)
        self._provider_page = self._provider_tab()
        self._search_page = self._search_tab()
        self._general_page = self._general_tab(ui_font_size, content_width)
        self.tabs.addTab(self._provider_page, "模型提供商")
        self.tabs.addTab(self._search_page, "联网搜索")
        self.tabs.addTab(self._general_page, "常规")
        layout.addWidget(self.tabs, 1)

        footer = QHBoxLayout()
        footer.setSpacing(10)
        self.status = QLabel(self)
        self.status.setTextFormat(Qt.TextFormat.PlainText)
        self.status.setWordWrap(True)
        self.status.setStyleSheet(f"color: {TOKENS.text_secondary}; font-size: 12px;")
        footer.addWidget(self.status, 1)

        close = QPushButton("关闭", self)
        close.setProperty("variant", "outline")
        close.setCursor(Qt.CursorShape.PointingHandCursor)
        close.clicked.connect(self.reject)
        footer.addWidget(close)
        layout.addLayout(footer)

        if not provider_settings_enabled:
            self._provider_page.setEnabled(False)
            self._search_page.setEnabled(False)
            self.tabs.setCurrentWidget(self._general_page)
            self.status.setText("当前为模拟引擎模式，仅可调整常规显示；切换到本地核心模式后可管理提供商与钥匙串。")

    def _provider_tab(self) -> QWidget:
        page = QWidget(self)
        layout = QVBoxLayout(page)
        layout.setContentsMargins(16, 14, 16, 14)
        layout.setSpacing(10)

        form = QFormLayout()
        form.setSpacing(8)
        form.setLabelAlignment(Qt.AlignmentFlag.AlignRight | Qt.AlignmentFlag.AlignVCenter)

        self.providers = QComboBox(page)
        self.providers.currentIndexChanged.connect(self._fill_provider)
        form.addRow("提供商", self.providers)

        self.name = QLineEdit(page)
        self.name.setPlaceholderText("例如 OpenAI、DeepSeek、本机中转")
        self.base = QLineEdit(page)
        self.base.setPlaceholderText("https://api.openai.com/v1")

        # API Key 输入行：密码掩码 + 显隐眼睛按钮
        key_row_host = QWidget(page)
        key_row = QHBoxLayout(key_row_host)
        key_row.setContentsMargins(0, 0, 0, 0)
        key_row.setSpacing(6)

        self.key = QLineEdit(key_row_host)
        self.key.setEchoMode(QLineEdit.EchoMode.Password)
        self.key.setMaxLength(4096)
        key_row.addWidget(self.key, 1)

        self.toggle_key_btn = QPushButton(key_row_host)
        self.toggle_key_btn.setProperty("variant", "ghost")
        self.toggle_key_btn.setIcon(svg_icon("eye_off", TOKENS.text_secondary, 15))
        self.toggle_key_btn.setToolTip("显示或隐藏 API Key")
        self.toggle_key_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self.toggle_key_btn.setFixedWidth(32)
        self.toggle_key_btn.clicked.connect(self._toggle_key_visibility)
        key_row.addWidget(self.toggle_key_btn)

        self.clear_key = QCheckBox("清除钥匙串中的密钥", page)
        self.clear_key.toggled.connect(lambda checked: self.key.setEnabled(self._keychain and not checked))

        form.addRow("名称", self.name)
        form.addRow("接口地址", self.base)
        form.addRow("API Key", key_row_host)
        form.addRow("", self.clear_key)
        layout.addLayout(form)

        # 远端模型拉取与模型表格工具行
        form_box = QHBoxLayout()
        form_box.setSpacing(6)
        self.remote = QComboBox(page)
        self.remote.setMinimumWidth(150)
        self.remote.setPlaceholderText("拉取后选择远端模型…")
        self.remote.setMaxVisibleItems(12)
        form_box.addWidget(self.remote, 1)
        self._button(form_box, "拉取列表", lambda: self._probe("provider.models"), page, variant="outline")
        self._button(form_box, "添加远端模型", self._add_remote, page, variant="outline")
        self._button(form_box, "添加自定义", lambda: self._add_model({}), page, variant="outline")
        self._button(form_box, "移除选中", self._remove_row, page, variant="ghost")
        layout.addLayout(form_box)

        self.models = QTableWidget(0, 5, page)
        self.models.setHorizontalHeaderLabels(["模型 ID", "显示名称", "视觉", "推理等级", "上下文窗口"])
        self.models.verticalHeader().setVisible(False)
        self.models.verticalHeader().setDefaultSectionSize(32)
        self.models.setAlternatingRowColors(True)
        self.models.horizontalHeader().setStretchLastSection(True)
        self.models.setColumnWidth(0, 170)
        self.models.setColumnWidth(1, 130)
        self.models.setColumnWidth(2, 46)
        self.models.setColumnWidth(3, 108)
        layout.addWidget(self.models, 1)

        actions = QHBoxLayout()
        actions.setSpacing(8)
        self.remove = self._button(actions, "删除提供商", self._remove_provider, page, variant="danger")
        actions.addStretch(1)
        self._button(actions, "测试连接", lambda: self._probe("provider.test"), page, variant="outline")
        self._button(actions, "保存提供商", self._save_provider, page, variant="primary")
        layout.addLayout(actions)
        return page

    def _search_tab(self) -> QWidget:
        page = QWidget(self)
        layout = QVBoxLayout(page)
        layout.setContentsMargins(18, 16, 18, 16)
        layout.setSpacing(12)

        self.search_enabled = QCheckBox("启用联网搜索", page)
        self.search_provider = QComboBox(page)
        self.search_provider.addItem("Bing RSS（免密钥）", "bing")
        self.search_provider.addItem("Brave Search", "brave")

        form = QFormLayout()
        form.setSpacing(10)
        form.addRow("", self.search_enabled)
        form.addRow("搜索服务", self.search_provider)
        layout.addLayout(form)

        hint = QLabel(
            "说明：Bing RSS 默认无需 API Key 即可在有项目与无项目对话中搜索；切换到 Brave 时使用启动环境中的 XINGZHOU_SEARCH_API_KEY。",
            page,
        )
        hint.setWordWrap(True)
        hint.setStyleSheet(f"color: {TOKENS.text_secondary}; font-size: 12px;")
        layout.addWidget(hint)

        layout.addStretch(1)
        row = QHBoxLayout()
        row.addStretch(1)
        self._button(row, "保存搜索设置", self._save_search, page, variant="primary")
        layout.addLayout(row)
        return page

    def _general_tab(self, ui_font_size: int, content_width: int) -> QWidget:
        page = QWidget(self)
        layout = QVBoxLayout(page)
        layout.setContentsMargins(18, 16, 18, 16)
        layout.setSpacing(12)

        form = QFormLayout()
        form.setSpacing(10)

        self.font_size_combo = QComboBox(page)
        for label, value in FONT_SIZE_CHOICES:
            self.font_size_combo.addItem(label, value)
        font_idx = max(0, self.font_size_combo.findData(ui_font_size))
        self.font_size_combo.setCurrentIndex(font_idx)
        self.font_size_combo.currentIndexChanged.connect(self._emit_appearance)
        form.addRow("界面字号", self.font_size_combo)

        self.width_combo = QComboBox(page)
        for label, value in CONTENT_WIDTH_CHOICES:
            self.width_combo.addItem(label, value)
        width_idx = max(0, self.width_combo.findData(content_width))
        self.width_combo.setCurrentIndex(width_idx)
        self.width_combo.currentIndexChanged.connect(self._emit_appearance)
        form.addRow("对话列宽", self.width_combo)

        layout.addLayout(form)

        tip = QLabel("外观修改会立即生效，不会中断当前正在运行的对话任务。", page)
        tip.setWordWrap(True)
        tip.setStyleSheet(f"color: {TOKENS.text_secondary}; font-size: 12px;")
        layout.addWidget(tip)
        layout.addStretch(1)
        return page

    @staticmethod
    def _button(row, text, callback, parent, variant: str = "outline") -> QPushButton:
        button = QPushButton(text, parent)
        button.setProperty("variant", variant)
        button.setCursor(Qt.CursorShape.PointingHandCursor)
        button.clicked.connect(callback)
        row.addWidget(button)
        return button

    def _toggle_key_visibility(self) -> None:
        self._key_visible = not self._key_visible
        self.key.setEchoMode(QLineEdit.EchoMode.Normal if self._key_visible else QLineEdit.EchoMode.Password)
        self.toggle_key_btn.setIcon(
            svg_icon("eye" if self._key_visible else "eye_off", TOKENS.text_secondary, 15)
        )

    def _emit_appearance(self) -> None:
        font_size = int(self.font_size_combo.currentData() or 13)
        width = int(self.width_combo.currentData() or 740)
        self.appearance_changed.emit(font_size, width)

    def request(self, method: str, data: dict) -> None:
        self.status.setText("正在处理…")
        self.tabs.setEnabled(False)
        self.requested.emit(method, data)

    def show_error(self, text: str) -> None:
        self.tabs.setEnabled(True)
        self.status.setText(text)

    def receive(self, method: str, raw: object) -> None:
        if not isinstance(raw, dict):
            self.show_error("引擎返回的设置格式无效。")
            return
        self.tabs.setEnabled(True)
        if method == "provider.test":
            self.status.setText(f"连接成功，提供商返回 {raw.get('modelCount', 0)} 个模型。")
        elif method == "provider.models":
            self.remote.clear()
            self.remote.addItems(raw.get("modelIds") or [])
            self.status.setText(f"已获取 {self.remote.count()} 个远端模型。")
        else:
            self._load(raw)
            self.status.setText("" if method == "config.get" else "设置已保存。")

    def _load(self, raw: dict) -> None:
        self._keychain = bool(raw.get("keychainAvailable"))
        self._providers = {item["id"]: item for item in (raw.get("providers") or [])}
        self.providers.blockSignals(True)
        self.providers.clear()
        self.providers.addItem("新建提供商", "")
        for id_, provider in self._providers.items():
            self.providers.addItem(provider["name"], id_)
        index = self.providers.findData(self._current_id)
        if index <= 0 and self._providers:
            index = 1
        self.providers.setCurrentIndex(max(0, index))
        self.providers.blockSignals(False)
        self._fill_provider()
        search = raw.get("search") or {}
        self.search_enabled.setChecked(bool(search.get("enabled")))
        self.search_provider.setCurrentIndex(max(0, self.search_provider.findData(search.get("provider"))))

    def _fill_provider(self) -> None:
        selected = self.providers.currentData()
        self._current_id = selected or uuid.uuid4().hex
        provider = self._providers.get(selected, {})
        self.name.setText(provider.get("name", ""))
        self.base.setText(provider.get("baseUrl", "https://api.openai.com/v1"))
        self.key.clear()
        self.clear_key.setChecked(False)
        self.clear_key.setEnabled(bool(provider.get("hasApiKey")))
        self.key.setEnabled(self._keychain)
        if not self._keychain:
            self.key.setPlaceholderText("此引擎未启用 macOS 钥匙串")
        else:
            self.key.setPlaceholderText("钥匙串中已保存，留空保留" if provider.get("hasApiKey") else "输入后保存至钥匙串")
        self.models.setRowCount(0)
        for model in provider.get("models") or []:
            self._add_model(model)
        self.remote.clear()
        self.remove.setEnabled(bool(provider))

    def _add_model(self, model: dict) -> None:
        row = self.models.rowCount()
        self.models.insertRow(row)
        for col, name in enumerate(("id", "name")):
            self.models.setItem(row, col, QTableWidgetItem(model.get(name, "")))
        vision = QCheckBox(self.models)
        vision.setChecked(bool(model.get("supportsImage")))
        self.models.setCellWidget(row, 2, vision)
        reasoning = QComboBox(self.models)
        for label, value in (
            ("服务默认", ""),
            ("无", "none"),
            ("最少", "minimal"),
            ("低", "low"),
            ("中", "medium"),
            ("高", "high"),
            ("极致", "xhigh"),
        ):
            reasoning.addItem(label, value)
        reasoning.setCurrentIndex(max(0, reasoning.findData(model.get("reasoningEffort", ""))))
        self.models.setCellWidget(row, 3, reasoning)
        window = QSpinBox(self.models)
        window.setRange(0, 10_000_000)
        window.setSpecialValueText("未知")
        window.setValue(model.get("contextWindow", 0))
        self.models.setCellWidget(row, 4, window)

    def _add_remote(self) -> None:
        selected = self.remote.currentText()
        if selected and all(self.models.item(row, 0).text() != selected for row in range(self.models.rowCount())):
            self._add_model({"id": selected})

    def _remove_row(self) -> None:
        if self.models.currentRow() >= 0:
            self.models.removeRow(self.models.currentRow())

    def _probe(self, method: str) -> None:
        payload = {"id": "" if self.clear_key.isChecked() else self._current_id, "baseUrl": self.base.text().strip()}
        if self.key.text():
            payload["apiKey"] = self.key.text()
        self.request(method, payload)

    def _save_provider(self) -> None:
        self.models.clearFocus()
        models = []
        for row in range(self.models.rowCount()):
            models.append(
                {
                    "id": self.models.item(row, 0).text().strip(),
                    "name": self.models.item(row, 1).text().strip(),
                    "supportsImage": self.models.cellWidget(row, 2).isChecked(),
                    "reasoningEffort": self.models.cellWidget(row, 3).currentData(),
                    "contextWindow": self.models.cellWidget(row, 4).value(),
                }
            )
        payload = {
            "id": self._current_id,
            "name": self.name.text().strip(),
            "baseUrl": self.base.text().strip(),
            "models": models,
            "clearApiKey": self.clear_key.isChecked(),
        }
        if self.key.text() and not self.clear_key.isChecked():
            payload["apiKey"] = self.key.text()
        self.request("provider.save", payload)

    def _remove_provider(self) -> None:
        self.request("provider.remove", {"id": self._current_id})

    def _save_search(self) -> None:
        self.request(
            "search.settings.set",
            {"enabled": self.search_enabled.isChecked(), "provider": self.search_provider.currentData()},
        )
