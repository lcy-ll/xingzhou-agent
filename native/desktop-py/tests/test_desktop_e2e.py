"""端到端无头桌面回归：真实 QProcess 拉起 Go 模拟引擎，验证完整交互闭环。"""

from __future__ import annotations

from PySide6.QtCore import QSize

from xingzhou_desktop.app import build_application
from xingzhou_desktop.engine.protocol import ImageAttachment

from conftest import make_png_bytes, wait_until


def test_full_mock_chat_project_image_stream_and_turn_navigation(qapp, mock_engine_bin: str) -> None:
    """验收 handoff 核心链路：
    打开种子聊天 → 新聊天 → 默认项目 / 清除 / 重选 → 粘贴与移除图片 → 发送 → 流式回复 → 左侧导航跳转。
    """
    _client, store, controller, window = build_application(engine_bin=mock_engine_bin, mode="mock")
    try:
        window.show()
        controller.start()
        # 1. 握手完成并自动打开种子聊天 chat_demo（含 2 条种子消息）
        wait_until(lambda: store.connected and store.active_chat_id == "chat_demo")
        wait_until(lambda: len(store.messages_for("chat_demo")) == 2)
        assert store.active_chat is not None
        assert store.active_chat.project_id == "proj_demo"
        assert window.sidebar.model.rowCount() >= 1

        # 2. 新聊天自动沿用当前项目 proj_demo
        window.sidebar.new_chat_btn.click()
        wait_until(lambda: store.active_chat_id not in (None, "chat_demo"))
        new_chat_id = store.active_chat_id
        assert new_chat_id is not None
        assert store.active_chat is not None
        assert store.active_chat.project_id == "proj_demo"

        # 3. 清除项目 → 新增本地项目并自动绑定
        controller.set_active_chat_project(None)
        wait_until(lambda: store.active_chat is not None and store.active_chat.project_id is None)
        assert window.composer.project_btn.text() == "选择项目"

        controller.add_project("/tmp/xingzhou-py-demo", name="前端演示项目", bind_to_active=True)
        wait_until(
            lambda: store.active_chat is not None
            and store.active_chat.project_id is not None
            and store.projects[store.active_chat.project_id].name == "前端演示项目"
        )
        assert window.composer.project_btn.text() == "前端演示项目"

        # 4. 粘贴两张图片并移除其中一张，再发送图文消息
        png_bytes = make_png_bytes(8, 8)
        att1 = ImageAttachment(local_id="img-1", media_type="image/png", raw_bytes=png_bytes, filename="a.png")
        att2 = ImageAttachment(local_id="img-2", media_type="image/png", raw_bytes=png_bytes, filename="b.png")
        assert controller.add_draft_image(att1)
        assert controller.add_draft_image(att2)
        assert len(store.draft_images(new_chat_id)) == 2

        controller.remove_draft_image("img-1")
        assert [item.local_id for item in store.draft_images(new_chat_id)] == ["img-2"]

        controller.send_message("第一轮图文提问", scenario="reply")
        wait_until(
            lambda: len(store.messages_for(new_chat_id)) == 2
            and store.active_task_for_chat(new_chat_id) is None
            and bool(store.messages_for(new_chat_id)[1].text.strip())
        )
        first_user_msg = store.messages_for(new_chat_id)[0]
        assert len(first_user_msg.images) == 1

        # 校验通过 image.get 按需拉取历史图片并异步解码为有效 QPixmap
        loaded_pixmaps = []
        controller.load_remote_image(
            new_chat_id,
            first_user_msg.images[0].id,
            QSize(64, 64),
            loaded_pixmaps.append,
        )
        wait_until(lambda: len(loaded_pixmaps) == 1)
        assert loaded_pixmaps[0] is not None and not loaded_pixmaps[0].isNull()

        # 5. 发送第二轮（search 场景），验证左侧轮次导航出现 2 条刻度并支持跳转 + 网页来源显示
        controller.send_message("第二轮联网搜索", scenario="search")
        wait_until(
            lambda: len(store.messages_for(new_chat_id)) == 4
            and store.active_task_for_chat(new_chat_id) is None
            and (store.latest_result_for_chat(new_chat_id) is not None)
            and len(store.latest_result_for_chat(new_chat_id).sources) == 1
        )
        assert window.thread_view.turn_nav.turn_count() == 2
        window.thread_view.jump_to_message(first_user_msg.id)
        assert window.thread_view.turn_nav.active_message_id == first_user_msg.id
    finally:
        window.close()


def test_slow_cancel_busy_guard_artifact_undo_and_restart(qapp, mock_engine_bin: str) -> None:
    """验收慢任务取消、运行中切项目拒绝（busy）、产物差异抽屉与撤销、模型能力校验及引擎重启恢复。"""
    _client, store, controller, window = build_application(engine_bin=mock_engine_bin, mode="mock")
    notices: list[tuple[str, str]] = []
    store.notice_raised.connect(lambda level, msg: notices.append((level, msg)))
    try:
        window.show()
        controller.start()
        wait_until(lambda: store.connected and store.active_chat_id == "chat_demo")

        controller.create_new_chat()
        wait_until(lambda: store.active_chat_id not in (None, "chat_demo"))
        chat_id = store.active_chat_id
        assert chat_id is not None

        # 1. 慢任务运行中禁止切换项目（busy），保留原项目，随后可正常取消
        controller.send_message("慢慢来", scenario="slow")
        wait_until(lambda: store.active_task_for_chat(chat_id) is not None)
        slow_task = store.active_task_for_chat(chat_id)
        assert slow_task is not None

        notices.clear()
        controller.set_active_chat_project(None)
        wait_until(lambda: any(level == "warn" for level, _ in notices))
        assert store.active_chat is not None and store.active_chat.project_id == "proj_demo"

        controller.cancel_active_task()
        wait_until(
            lambda: store.tasks_by_id[slow_task.id].status == "cancelled"
            and store.active_task_for_chat(chat_id) is None
        )

        # 2. 产物场景：生成 demo.txt 差异 → 打开代码审查抽屉 → 执行撤销
        controller.send_message("生成产物", scenario="artifact")
        wait_until(
            lambda: store.active_task_for_chat(chat_id) is None
            and store.latest_result_for_chat(chat_id) is not None
            and store.latest_result_for_chat(chat_id).undo == "available"
        )
        artifact_result = store.latest_result_for_chat(chat_id)
        assert artifact_result is not None
        assert artifact_result.files[0].path == "demo.txt"

        window._open_review_for_file(artifact_result.task_id, "demo.txt")
        assert window.review_drawer.isVisible()
        assert "+行舟模拟产物" in window.review_drawer._diff_editor.toPlainText()

        controller.undo_task(chat_id, artifact_result.task_id)
        wait_until(lambda: store.results_by_task[artifact_result.task_id].undo == "undone")

        # 3. 仅发图（无正文）允许正常发送并完成回复
        controller.add_draft_image(
            ImageAttachment(local_id="img-only", media_type="image/png", raw_bytes=make_png_bytes(), filename="only.png")
        )
        assert window.composer.send_btn.isEnabled()
        msg_count_before = len(store.messages_for(chat_id))
        controller.send_message("", scenario="reply")
        wait_until(
            lambda: len(store.messages_for(chat_id)) == msg_count_before + 2
            and store.active_task_for_chat(chat_id) is None
        )

        # 4. failure 场景：展示明确错误并在结束后恢复输入态
        msg_count_before = len(store.messages_for(chat_id))
        controller.send_message("触发模拟失败", scenario="failure")
        wait_until(
            lambda: len(store.messages_for(chat_id)) == msg_count_before + 2
            and store.active_task_for_chat(chat_id) is None
        )
        failed_assistant = store.messages_for(chat_id)[-1]
        assert failed_assistant.task_id is not None
        failed_task = store.tasks_by_id[failed_assistant.task_id]
        assert failed_task.status == "failed"
        assert failed_task.error is not None and failed_task.error.code == "model_error"

        # 5. 切到纯文本模型 mock-text 后贴图发送应收到明确能力提示
        controller.select_model("mock-text")
        wait_until(lambda: store.active_model_id == "mock-text")
        notices.clear()
        controller.add_draft_image(
            ImageAttachment(local_id="img-x", media_type="image/png", raw_bytes=make_png_bytes(), filename="x.png")
        )
        controller.send_message("看看图", scenario="reply")
        wait_until(lambda: any("图片" in msg for _, msg in notices))

        # 6. 重启 Go 引擎后重新握手并恢复到全新种子态
        controller.restart_engine()
        wait_until(lambda: store.connected and store.active_chat_id == "chat_demo")
        wait_until(lambda: len(store.messages_for("chat_demo")) == 2)
    finally:
        window.close()
