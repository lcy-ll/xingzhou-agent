package bots

import (
	"bytes"
	"encoding/base64"
	"errors"
	"image"
	"image/color"
	"image/png"
	"testing"
	"time"

	"xingzhou-agent/native/engine-go/internal/task"
)

func testPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 255, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}

func waitChatIdle(t *testing.T, cs *ChatService, chatID string) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		cs.mu.Lock()
		active := cs.active[chatID] != nil
		cs.mu.Unlock()
		if !active {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("chat %s still running", chatID)
}

func TestSendImagesStoresEntryAndPassesToRunner(t *testing.T) {
	runner := &stubCapRunner{reply: "看图完成", models: []task.Model{{ID: "vision-model", Name: "Vision", SupportsImage: true}}}
	st, cs := openCapTestEnv(t, runner)
	bot, err := st.Create(CreateInput{Handle: "visionbot", Name: "视觉助手", Model: "vision-model"})
	if err != nil {
		t.Fatalf("create bot: %v", err)
	}
	raw := testPNG(t)
	encoded := base64.StdEncoding.EncodeToString(raw)

	// 纯图片（无文字）也可发送，条目记录图片元数据，执行器收到图片正文，之后可按归属读取。
	res, err := cs.Send(bot.ID, bot.DefaultChatID, "", task.ImageInput{MediaType: "image/png", DataBase64: encoded})
	if err != nil {
		t.Fatalf("send image: %v", err)
	}
	metas := payloadImageMetas(res.UserEntry.Payload["images"])
	if len(metas) != 1 || metas[0].ID == "" || metas[0].MediaType != "image/png" || metas[0].SizeBytes != len(raw) {
		t.Fatalf("unexpected image metas: %+v", metas)
	}
	waitChatIdle(t, cs, bot.DefaultChatID)
	cs.Wait()

	turns := runner.lastIn.Turns
	if len(turns) == 0 || turns[len(turns)-1].Role != "user" {
		t.Fatalf("runner did not receive user turn: %+v", turns)
	}
	turn := turns[len(turns)-1]
	if len(turn.Images) != 1 || turn.Images[0].DataBase64 != encoded || turn.Images[0].MediaType != "image/png" {
		t.Fatalf("runner turn images mismatch: %+v", turn.Images)
	}
	if turn.Text == "" {
		t.Fatalf("纯图片消息应带文字占位，避免模型无内容")
	}

	data, err := cs.Image(bot.ID, bot.DefaultChatID, metas[0].ID)
	if err != nil {
		t.Fatalf("read image: %v", err)
	}
	if data.MediaType != "image/png" || data.DataBase64 != encoded || data.SizeBytes != len(raw) {
		t.Fatalf("image data mismatch: %+v", data)
	}

	// 文字 + 图片：线程历史里 user 条目带 images，再发一轮时 runner 历史轮次也含图片。
	res2, err := cs.Send(bot.ID, bot.DefaultChatID, "这是什么 ", task.ImageInput{MediaType: "image/png", DataBase64: encoded})
	if err != nil {
		t.Fatalf("send text+image: %v", err)
	}
	if len(payloadImageMetas(res2.UserEntry.Payload["images"])) != 1 {
		t.Fatalf("expected 1 image meta on second message")
	}
	waitChatIdle(t, cs, bot.DefaultChatID)
	cs.Wait()
	userTurns, totalImages := 0, 0
	for _, tr := range runner.lastIn.Turns {
		if tr.Role == "user" && len(tr.Images) > 0 {
			userTurns++
			totalImages += len(tr.Images)
		}
	}
	if userTurns != 2 || totalImages != 2 {
		t.Fatalf("expected 2 user turns with images, got turns=%d images=%d (%+v)", userTurns, totalImages, runner.lastIn.Turns)
	}
	// 纯文字仍可正常发送。
	if _, err := cs.Send(bot.ID, bot.DefaultChatID, "继续"); err != nil {
		t.Fatalf("send text: %v", err)
	}
	waitChatIdle(t, cs, bot.DefaultChatID)
	cs.Wait()
}

func TestSendImagesRejectsInvalidAndUnsupported(t *testing.T) {
	runner := &stubCapRunner{reply: "ok", models: []task.Model{
		{ID: "text-model", Name: "Text"},
		{ID: "vision-model", Name: "Vision", SupportsImage: true},
	}}
	st, cs := openCapTestEnv(t, runner)
	textBot, err := st.Create(CreateInput{Handle: "textbot", Name: "纯文本", Model: "text-model"})
	if err != nil {
		t.Fatalf("create text bot: %v", err)
	}
	visionBot, err := st.Create(CreateInput{Handle: "visionbot2", Name: "视觉", Model: "vision-model"})
	if err != nil {
		t.Fatalf("create vision bot: %v", err)
	}
	raw := testPNG(t)
	encoded := base64.StdEncoding.EncodeToString(raw)

	// 空文本 + 无图片仍报空消息。
	if _, err := cs.Send(textBot.ID, textBot.DefaultChatID, "  "); !errors.Is(err, ErrEmptyPrompt) {
		t.Fatalf("expected ErrEmptyPrompt, got %v", err)
	}
	// 纯文本模型带图被拒绝，且不留下条目/活跃状态。
	if _, err := cs.Send(textBot.ID, textBot.DefaultChatID, "看图", task.ImageInput{MediaType: "image/png", DataBase64: encoded}); !errors.Is(err, ErrImageUnsupported) {
		t.Fatalf("expected ErrImageUnsupported, got %v", err)
	}
	entries, _ := cs.ListEntries(textBot.MainSessionID, 0)
	if len(entries) != 0 {
		t.Fatalf("拒绝后不应写入条目: %+v", entries)
	}
	// 纯文本模型不带图仍然正常。
	if _, err := cs.Send(textBot.ID, textBot.DefaultChatID, "你好"); err != nil {
		t.Fatalf("send text: %v", err)
	}
	waitChatIdle(t, cs, textBot.DefaultChatID)
	cs.Wait()

	// 格式非法（伪造 png 的文本）、媒体类型非法、超过张数上限。
	badB64 := base64.StdEncoding.EncodeToString([]byte("not an image"))
	if _, err := cs.Send(visionBot.ID, visionBot.DefaultChatID, "x", task.ImageInput{MediaType: "image/png", DataBase64: badB64}); !errors.Is(err, ErrInvalidImages) {
		t.Fatalf("expected ErrInvalidImages for bad content, got %v", err)
	}
	if _, err := cs.Send(visionBot.ID, visionBot.DefaultChatID, "x", task.ImageInput{MediaType: "image/bmp", DataBase64: encoded}); !errors.Is(err, ErrInvalidImages) {
		t.Fatalf("expected ErrInvalidImages for bad media, got %v", err)
	}
	many := make([]task.ImageInput, 0, task.MaxImages+1)
	for i := 0; i < task.MaxImages+1; i++ {
		many = append(many, task.ImageInput{MediaType: "image/png", DataBase64: encoded})
	}
	if _, err := cs.Send(visionBot.ID, visionBot.DefaultChatID, "x", many...); !errors.Is(err, ErrInvalidImages) {
		t.Fatalf("expected ErrInvalidImages for too many images, got %v", err)
	}

	// 图片归属校验：图片属于主对话，用另一个对话读取应被拒绝。
	res, err := cs.Send(visionBot.ID, visionBot.DefaultChatID, "图", task.ImageInput{MediaType: "image/png", DataBase64: encoded})
	if err != nil {
		t.Fatalf("send to vision bot: %v", err)
	}
	waitChatIdle(t, cs, visionBot.DefaultChatID)
	cs.Wait()
	imgMeta := payloadImageMetas(res.UserEntry.Payload["images"])[0]
	other, err := st.CreateChat(visionBot.ID, "对话 2")
	if err != nil {
		t.Fatalf("create chat: %v", err)
	}
	if _, err := cs.Image(visionBot.ID, other.ID, imgMeta.ID); !errors.Is(err, ErrImageNotFound) {
		t.Fatalf("expected ErrImageNotFound across chats, got %v", err)
	}
	// 不支持视觉时历史图片不喂给执行器，仅保留文字占位。
	turns := cs.buildTurns(visionBot.MainSessionID, false)
	if len(turns) == 0 || len(turns[0].Images) != 0 || turns[0].Text == "" {
		t.Fatalf("non-vision turns should drop images and keep placeholder: %+v", turns)
	}
	// 支持视觉时历史图片正文可还原。
	withImages := cs.buildTurns(visionBot.MainSessionID, true)
	if len(withImages) == 0 || len(withImages[0].Images) != 1 || withImages[0].Images[0].DataBase64 != encoded {
		t.Fatalf("vision turns should include image data: %+v", withImages)
	}
}
