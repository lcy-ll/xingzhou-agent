"""用真实 QProcess 验证首次配置和用量组件的基本交互。"""

from __future__ import annotations

import os

from xingzhou_desktop.app import build_application
from xingzhou_desktop.engine.protocol import ContextUsage

from conftest import wait_until


def test_core_provider_dialog_updates_available_models(qapp, mock_engine_bin, tmp_path, monkeypatch):
    for key in os.environ:
        if key.startswith(("XINGZHOU_MODEL_", "XINGZHOU_SEARCH_")):
            monkeypatch.delenv(key)
    monkeypatch.setenv("XINGZHOU_DATA_DIR", str(tmp_path))
    client, store, controller, window = build_application(mock_engine_bin, mode="live")
    try:
        controller.start()
        wait_until(lambda: store.connected and store.capabilities.provider_settings)
        assert not store.capabilities.chat_send
        window._open_settings()
        dialog = window._settings_dialog
        assert dialog is not None
        wait_until(lambda: dialog.tabs.isEnabled())
        dialog.name.setText("本机模型")
        dialog.base.setText("http://127.0.0.1:9/v1")
        dialog._add_model({"id": "custom", "supportsImage": True, "reasoningEffort": "high", "contextWindow": 64000})
        dialog._save_provider()
        wait_until(lambda: store.capabilities.chat_send and len(store.models) == 1)
        assert store.models[0].supports_image
        assert store.models[0].id.endswith(":custom")
        assert dialog.key.text() == ""

        usage = ContextUsage.from_dict({
            "inputTokens": 200, "outputTokens": 50, "totalTokens": 250,
            "contextTokens": 100, "contextWindow": 64000,
            "rounds": 2, "source": "mixed", "contextSource": "reported",
        })
        window.usage_button.set_usage(usage)
        assert "250" in window.usage_button._description.text()
        assert "实报与估算混合" in window.usage_button._description.text()
        dialog.reject()
    finally:
        controller.shutdown()
        window.close()
