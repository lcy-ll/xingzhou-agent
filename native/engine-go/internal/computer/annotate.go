// 纯 Go 屏幕截图缩放与 Set-of-Mark（SoM）编号标注器：在 PNG 截图上绘制高对比度控件框与 [1][2] 编号，显著提升模型视觉点击精度。
package computer

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math"
	"strings"
)

const maxScreenshotWidth = 1440

// 3x5 / 5x7 极简数字位图字库（仅 0-9，用于纯 Go 无外部字体依赖绘制清晰标号徽章）。
var digitFont5x7 = map[rune][7]uint8{
	'0': {0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110},
	'1': {0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110},
	'2': {0b01110, 0b10001, 0b00001, 0b00110, 0b01000, 0b10000, 0b11111},
	'3': {0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110},
	'4': {0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010},
	'5': {0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110},
	'6': {0b01110, 0b10000, 0b11110, 0b10001, 0b10001, 0b10001, 0b01110},
	'7': {0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000},
	'8': {0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110},
	'9': {0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00001, 0b01110},
}

// ProcessAndAnnotatePNG 将原始截屏按目标逻辑尺寸缩放（最高宽 1440px 省 Token），
// 并在 annotate=true 时把可见无障碍控件的边界框与 [ID] 编号清晰绘制到图像上。
func ProcessAndAnnotatePNG(rawPNG []byte, originX, originY, logicalW, logicalH int, elements []UIElement, annotate bool) ([]byte, int, int, error) {
	src, err := png.Decode(bytes.NewReader(rawPNG))
	if err != nil {
		return nil, 0, 0, fmt.Errorf("解码截屏 PNG 失败: %w", err)
	}
	srcBounds := src.Bounds()
	srcW, srcH := srcBounds.Dx(), srcBounds.Dy()
	if srcW <= 0 || srcH <= 0 {
		return nil, 0, 0, fmt.Errorf("截屏尺寸无效: %dx%d", srcW, srcH)
	}
	if logicalW <= 0 {
		logicalW = srcW
	}
	if logicalH <= 0 {
		logicalH = srcH
	}

	// 将 Retina 2x 截图缩放到清晰且省 Token 的目标尺寸（不超过逻辑尺寸且宽度上限 1440px）。
	dstW := min(srcW, logicalW)
	if dstW > maxScreenshotWidth {
		dstW = maxScreenshotWidth
	}
	if dstW <= 0 {
		dstW = srcW
	}
	dstH := int(math.Round(float64(srcH) * float64(dstW) / float64(srcW)))
	if dstH <= 0 {
		dstH = srcH
	}

	canvas := resizeBilinear(src, dstW, dstH)
	if annotate && len(elements) > 0 {
		scaleX := float64(dstW) / float64(logicalW)
		scaleY := float64(dstH) / float64(logicalH)
		for _, el := range elements {
			rx := int(math.Round(float64(el.Bounds.X-originX) * scaleX))
			ry := int(math.Round(float64(el.Bounds.Y-originY) * scaleY))
			rw := int(math.Round(float64(el.Bounds.W) * scaleX))
			rh := int(math.Round(float64(el.Bounds.H) * scaleY))
			if rw < 6 || rh < 6 || rx >= dstW || ry >= dstH || rx+rw <= 0 || ry+rh <= 0 {
				continue
			}
			col := roleColor(el.Role)
			drawRectOutline(canvas, rx, ry, rw, rh, 2, col)
			drawNumberBadge(canvas, rx, ry, el.ID, col)
		}
	}

	var out bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.DefaultCompression}
	if err := enc.Encode(&out, canvas); err != nil {
		return nil, 0, 0, fmt.Errorf("编码标注 PNG 失败: %w", err)
	}
	return out.Bytes(), dstW, dstH, nil
}

// roleColor 按控件角色分配高对比度语义色（输入类蓝色、按钮/链接橙红、选择类紫色）。
func roleColor(role string) color.RGBA {
	r := strings.ToLower(role)
	switch {
	case strings.Contains(r, "text") || strings.Contains(r, "search") || strings.Contains(r, "combo"):
		return color.RGBA{R: 37, G: 99, B: 235, A: 255} // 蓝：输入框
	case strings.Contains(r, "check") || strings.Contains(r, "radio") || strings.Contains(r, "tab") || strings.Contains(r, "popup"):
		return color.RGBA{R: 147, G: 51, B: 234, A: 255} // 紫：切换/下拉
	default:
		return color.RGBA{R: 220, G: 38, B: 38, A: 255} // 红：按钮/链接/菜单
	}
}

// resizeBilinear 使用双线性插值快速缩放图像为 RGBA 画布，保证文字边缘清晰可读。
func resizeBilinear(src image.Image, dstW, dstH int) *image.RGBA {
	sb := src.Bounds()
	srcW, srcH := sb.Dx(), sb.Dy()
	dst := image.NewRGBA(image.Rect(0, 0, dstW, dstH))
	if srcW == dstW && srcH == dstH {
		draw.Draw(dst, dst.Bounds(), src, sb.Min, draw.Src)
		return dst
	}
	// 先统一拷贝为 NRGBA/RGBA 以避免高频接口虚拟调用。
	srcRGBA, ok := src.(*image.RGBA)
	if !ok {
		srcRGBA = image.NewRGBA(image.Rect(0, 0, srcW, srcH))
		draw.Draw(srcRGBA, srcRGBA.Bounds(), src, sb.Min, draw.Src)
	}
	xRatio := float64(srcW) / float64(dstW)
	yRatio := float64(srcH) / float64(dstH)
	for y := 0; y < dstH; y++ {
		sy := (float64(y)+0.5)*yRatio - 0.5
		if sy < 0 {
			sy = 0
		}
		y0 := int(sy)
		y1 := min(y0+1, srcH-1)
		wy := sy - float64(y0)
		for x := 0; x < dstW; x++ {
			sx := (float64(x)+0.5)*xRatio - 0.5
			if sx < 0 {
				sx = 0
			}
			x0 := int(sx)
			x1 := min(x0+1, srcW-1)
			wx := sx - float64(x0)

			o00 := y0*srcRGBA.Stride + x0*4
			o10 := y0*srcRGBA.Stride + x1*4
			o01 := y1*srcRGBA.Stride + x0*4
			o11 := y1*srcRGBA.Stride + x1*4
			dOff := y*dst.Stride + x*4
			for c := 0; c < 4; c++ {
				top := float64(srcRGBA.Pix[o00+c])*(1-wx) + float64(srcRGBA.Pix[o10+c])*wx
				bot := float64(srcRGBA.Pix[o01+c])*(1-wx) + float64(srcRGBA.Pix[o11+c])*wx
				dst.Pix[dOff+c] = uint8(math.Round(top*(1-wy) + bot*wy))
			}
		}
	}
	return dst
}

// drawRectOutline 在画布上绘制指定线宽的矩形边框。
func drawRectOutline(img *image.RGBA, x, y, w, h, thickness int, col color.RGBA) {
	b := img.Bounds()
	fill := func(x0, y0, x1, y1 int) {
		x0 = max(b.Min.X, x0)
		y0 = max(b.Min.Y, y0)
		x1 = min(b.Max.X, x1)
		y1 = min(b.Max.Y, y1)
		for py := y0; py < y1; py++ {
			for px := x0; px < x1; px++ {
				img.SetRGBA(px, py, col)
			}
		}
	}
	fill(x, y, x+w, y+thickness)
	fill(x, y+h-thickness, x+w, y+h)
	fill(x, y, x+thickness, y+h)
	fill(x+w-thickness, y, x+w, y+h)
}

// drawNumberBadge 在控件左上角绘制白字彩色底的编号徽章（如 1、12），自动贴边防出界。
func drawNumberBadge(img *image.RGBA, x, y, id int, bg color.RGBA) {
	label := fmt.Sprintf("%d", id)
	scale := 1
	charW := 5 * scale
	charH := 7 * scale
	gap := 1 * scale
	padX, padY := 3, 2
	boxW := len(label)*charW + max(0, len(label)-1)*gap + padX*2
	boxH := charH + padY*2

	b := img.Bounds()
	bx := x
	by := y - boxH
	if by < b.Min.Y {
		by = y + 1
	}
	if bx < b.Min.X {
		bx = b.Min.X
	}
	if bx+boxW > b.Max.X {
		bx = max(b.Min.X, b.Max.X-boxW)
	}
	if by+boxH > b.Max.Y {
		by = max(b.Min.Y, b.Max.Y-boxH)
	}

	// 填充彩色背景与 1px 深色描边提升对比度
	border := color.RGBA{R: 15, G: 23, B: 42, A: 255}
	for py := by; py < by+boxH; py++ {
		for px := bx; px < bx+boxW; px++ {
			if px == bx || px == bx+boxW-1 || py == by || py == by+boxH-1 {
				img.SetRGBA(px, py, border)
			} else {
				img.SetRGBA(px, py, bg)
			}
		}
	}

	white := color.RGBA{R: 255, G: 255, B: 255, A: 255}
	curX := bx + padX
	curY := by + padY
	for _, ch := range label {
		glyph, ok := digitFont5x7[ch]
		if !ok {
			continue
		}
		for row := 0; row < 7; row++ {
			bits := glyph[row]
			for col := 0; col < 5; col++ {
				if bits&(1<<(4-col)) != 0 {
					img.SetRGBA(curX+col, curY+row, white)
				}
			}
		}
		curX += charW + gap
	}
}
