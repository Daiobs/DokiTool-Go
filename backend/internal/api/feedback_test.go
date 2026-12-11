package api

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func makeTestJPEGWithEXIF(t *testing.T, w, h int, secretMarker string) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, color.RGBA{R: uint8((x * 13) % 255), G: uint8((y * 29) % 255), B: 180, A: 255})
		}
	}
	var base bytes.Buffer
	if err := jpeg.Encode(&base, img, &jpeg.Options{Quality: 90}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	raw := base.Bytes()
	// Insert a synthetic APP1 EXIF segment right after SOI (FF D8).
	exifPayload := append([]byte("Exif\x00\x00"), []byte(secretMarker)...)
	segLen := uint16(len(exifPayload) + 2)
	var withExif bytes.Buffer
	withExif.Write(raw[:2])
	withExif.Write([]byte{0xff, 0xe1, byte(segLen >> 8), byte(segLen)})
	withExif.Write(exifPayload)
	withExif.Write(raw[2:])
	return withExif.Bytes()
}

func makePNGChunk(chunkType string, data []byte) []byte {
	var buf bytes.Buffer
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(data)))
	buf.Write(lenBuf[:])
	buf.WriteString(chunkType)
	buf.Write(data)
	crc := crc32.NewIEEE()
	_, _ = crc.Write([]byte(chunkType))
	_, _ = crc.Write(data)
	var crcBuf [4]byte
	binary.BigEndian.PutUint32(crcBuf[:], crc.Sum32())
	buf.Write(crcBuf[:])
	return buf.Bytes()
}

func makeTestPNGWithMetadata(t *testing.T, w, h int, secretMarker string) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	img.Set(0, 0, color.NRGBA{R: 12, G: 34, B: 56, A: 200})
	var base bytes.Buffer
	if err := png.Encode(&base, img); err != nil {
		t.Fatalf("png.Encode: %v", err)
	}
	raw := base.Bytes()
	// Insert a tEXt and eXIf chunk right before IEND (last 12 bytes).
	textChunk := makePNGChunk("tEXt", append([]byte("Comment\x00"), []byte(secretMarker)...))
	exifChunk := makePNGChunk("eXIf", []byte("MM\x00*\x00\x00\x00\x08"+secretMarker))
	var out bytes.Buffer
	out.Write(raw[:len(raw)-12])
	out.Write(textChunk)
	out.Write(exifChunk)
	out.Write(raw[len(raw)-12:])
	return out.Bytes()
}

func makeTestWebPWithEXIF(w, h int, secretMarker string, withAlpha bool) []byte {
	var body bytes.Buffer
	body.WriteString("WEBP")

	var vp8x [10]byte
	vp8x[0] = 0x08 | 0x04 // EXIF + XMP bits
	if withAlpha {
		vp8x[0] |= 0x10 // Alpha bit
	}
	wMinus1 := uint32(w - 1)
	hMinus1 := uint32(h - 1)
	vp8x[4] = byte(wMinus1)
	vp8x[5] = byte(wMinus1 >> 8)
	vp8x[6] = byte(wMinus1 >> 16)
	vp8x[7] = byte(hMinus1)
	vp8x[8] = byte(hMinus1 >> 8)
	vp8x[9] = byte(hMinus1 >> 16)
	writeRIFFChunk(&body, "VP8X", vp8x[:])

	if withAlpha {
		// Uncompressed alpha channel (compression=0, 1 byte header + w*h bytes)
		alph := make([]byte, 1+w*h)
		alph[0] = 0x00
		for i := 1; i < len(alph); i++ {
			alph[i] = 0xff
		}
		writeRIFFChunk(&body, "ALPH", alph)
		// Minimal valid VP8 keyframe header (firstPartLen=4, sync code 9d 01 2a, w, h + 4 payload bytes)
		vp8 := make([]byte, 14)
		frameTag := uint32(4 << 5) // keyframe bit 0 = 0
		vp8[0] = byte(frameTag)
		vp8[1] = byte(frameTag >> 8)
		vp8[2] = byte(frameTag >> 16)
		vp8[3], vp8[4], vp8[5] = 0x9d, 0x01, 0x2a
		binary.LittleEndian.PutUint16(vp8[6:8], uint16(w))
		binary.LittleEndian.PutUint16(vp8[8:10], uint16(h))
		writeRIFFChunk(&body, "VP8 ", vp8)
	} else {
		// Minimal valid VP8L header (0x2f + 14-bit w-1 + 14-bit h-1 + 1 alpha bit + 3 version=0 bits)
		vp8l := make([]byte, 12)
		vp8l[0] = 0x2f
		bits := (uint32(w-1) & 0x3fff) | ((uint32(h-1) & 0x3fff) << 14)
		binary.LittleEndian.PutUint32(vp8l[1:5], bits)
		writeRIFFChunk(&body, "VP8L", vp8l)
	}

	writeRIFFChunk(&body, "EXIF", []byte("Exif\x00\x00"+secretMarker))
	writeRIFFChunk(&body, "XMP ", []byte("<x:xmpmeta>"+secretMarker+"</x:xmpmeta>"))

	var out bytes.Buffer
	out.WriteString("RIFF")
	var sizeBuf [4]byte
	binary.LittleEndian.PutUint32(sizeBuf[:], uint32(body.Len()))
	out.Write(sizeBuf[:])
	out.Write(body.Bytes())
	return out.Bytes()
}

func makeMultipartFeedbackRequest(t *testing.T, url string, fields map[string]string, fileField, fileName string, fileBytes []byte) *http.Request {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("WriteField(%s): %v", k, err)
		}
	}
	if fileField != "" {
		fw, err := mw.CreateFormFile(fileField, fileName)
		if err != nil {
			t.Fatalf("CreateFormFile: %v", err)
		}
		if _, err := fw.Write(fileBytes); err != nil {
			t.Fatalf("write file bytes: %v", err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("mw.Close: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, url, &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.RemoteAddr = "198.51.100.25:44321"
	return req
}

func newTestFeedbackServer(t *testing.T, dir string, clock *time.Time, clockMu *sync.Mutex) (*Handler, http.Handler, *FeedbackStore, map[string]string) {
	t.Helper()
	c, err := catalog.Load()
	if err != nil {
		t.Fatalf("catalog.Load: %v", err)
	}
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return *clock
	}
	h, err := New(c, map[string]Adapter{}, nowFn, nil)
	if err != nil {
		t.Fatalf("api.New: %v", err)
	}
	var store *FeedbackStore
	if dir != "" {
		store = NewFeedbackStore(dir, nowFn, nil)
		h.SetFeedbackStore(store)
	}

	tokens := map[string]string{
		"owner":  "owner_feedback_test_token_0123456789abcdef",
		"agent":  "agent_feedback_test_token_0123456789abcdef",
		"friend": "friend_feedback_test_token_0123456789abcde",
	}
	hashOf := func(raw string) string {
		sum := sha256.Sum256([]byte(raw))
		return strings.ToLower(string(encodeHexLower(sum[:])))
	}
	cfg := DefaultAdmissionConfig()
	reg, err := ParseAPIKeyRegistry([]byte(`{"keys":[`+
		`{"id":"owner-1","role":"owner","token_sha256":"`+hashOf(tokens["owner"])+`","enabled":true},`+
		`{"id":"agent-1","role":"agent","token_sha256":"`+hashOf(tokens["agent"])+`","enabled":true},`+
		`{"id":"friend-1","role":"friend","token_sha256":"`+hashOf(tokens["friend"])+`","enabled":true}`+
		`]}`), true, OwnerAuth{}, cfg, nil)
	if err != nil {
		t.Fatalf("ParseAPIKeyRegistry: %v", err)
	}
	entry, err := WithAdmissionWithRegistry(h, nil, "direct", "", cfg, reg)
	if err != nil {
		t.Fatalf("WithAdmissionWithRegistry: %v", err)
	}
	if adm, ok := entry.(*admission); ok {
		adm.now = nowFn
	}
	return h, entry, store, tokens
}

func encodeHexLower(src []byte) []byte {
	const hexChars = "0123456789abcdef"
	dst := make([]byte, len(src)*2)
	for i, b := range src {
		dst[i*2] = hexChars[b>>4]
		dst[i*2+1] = hexChars[b&0x0f]
	}
	return dst
}

func TestSanitizeFeedbackScreenshotStripsEXIFAndBlocksForgedOrBombImages(t *testing.T) {
	// 1. JPEG EXIF stripping
	jpegMarker := "SECRET_GPS_LAT_35.6895_CAMERA_MODEL"
	rawJPEG := makeTestJPEGWithEXIF(t, 64, 48, jpegMarker)
	if !bytes.Contains(rawJPEG, []byte(jpegMarker)) {
		t.Fatal("fixture missing EXIF marker")
	}
	cleanJPEG, err := SanitizeFeedbackScreenshot(rawJPEG)
	if err != nil {
		t.Fatalf("SanitizeFeedbackScreenshot(JPEG): %v", err)
	}
	if cleanJPEG.Ext != "jpg" || cleanJPEG.MIMEType != "image/jpeg" || cleanJPEG.Width != 64 || cleanJPEG.Height != 48 {
		t.Fatalf("unexpected clean JPEG meta: %+v", cleanJPEG)
	}
	if bytes.Contains(cleanJPEG.Data, []byte(jpegMarker)) || bytes.Contains(cleanJPEG.Data, []byte("Exif")) {
		t.Fatal("sanitized JPEG retained EXIF metadata")
	}
	if _, err := jpeg.Decode(bytes.NewReader(cleanJPEG.Data)); err != nil {
		t.Fatalf("sanitized JPEG failed decode: %v", err)
	}

	// 2. PNG eXIf + tEXt stripping
	pngMarker := "SECRET_PNG_AUTHOR_DEVICE_SERIAL"
	rawPNG := makeTestPNGWithMetadata(t, 32, 24, pngMarker)
	if !bytes.Contains(rawPNG, []byte(pngMarker)) {
		t.Fatal("fixture missing PNG metadata marker")
	}
	cleanPNG, err := SanitizeFeedbackScreenshot(rawPNG)
	if err != nil {
		t.Fatalf("SanitizeFeedbackScreenshot(PNG): %v", err)
	}
	if cleanPNG.Ext != "png" || cleanPNG.MIMEType != "image/png" || cleanPNG.Width != 32 || cleanPNG.Height != 24 {
		t.Fatalf("unexpected clean PNG meta: %+v", cleanPNG)
	}
	if bytes.Contains(cleanPNG.Data, []byte(pngMarker)) || bytes.Contains(cleanPNG.Data, []byte("eXIf")) || bytes.Contains(cleanPNG.Data, []byte("tEXt")) {
		t.Fatal("sanitized PNG retained metadata chunks")
	}
	if _, err := png.Decode(bytes.NewReader(cleanPNG.Data)); err != nil {
		t.Fatalf("sanitized PNG failed decode: %v", err)
	}

	// 3. WebP (VP8L and VP8+ALPH) EXIF/XMP stripping & canonical RIFF rebuild
	for _, tc := range []struct {
		name      string
		withAlpha bool
	}{
		{"webp_lossless", false},
		{"webp_lossy_alpha", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			marker := "SECRET_WEBP_GPS_XMP_PAYLOAD"
			rawWebP := makeTestWebPWithEXIF(16, 12, marker, tc.withAlpha)
			cleanWebP, err := SanitizeFeedbackScreenshot(rawWebP)
			if err != nil {
				t.Fatalf("SanitizeFeedbackScreenshot(%s): %v", tc.name, err)
			}
			if cleanWebP.Ext != "webp" || cleanWebP.MIMEType != "image/webp" || cleanWebP.Width != 16 || cleanWebP.Height != 12 {
				t.Fatalf("unexpected clean WebP meta: %+v", cleanWebP)
			}
			if bytes.Contains(cleanWebP.Data, []byte(marker)) || bytes.Contains(cleanWebP.Data, []byte("EXIF")) || bytes.Contains(cleanWebP.Data, []byte("XMP ")) {
				t.Fatalf("%s retained EXIF/XMP metadata", tc.name)
			}
			if !tc.withAlpha && bytes.Contains(cleanWebP.Data, []byte("VP8X")) {
				t.Fatalf("%s should strip unnecessary VP8X wrapper when no alpha exists", tc.name)
			}
		})
	}

	// 4. Forged SVG / HTML / trailing polyglot WebP / animated WebP / pixel bombs must all fail closed.
	if _, err := SanitizeFeedbackScreenshot([]byte(`<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>`)); err == nil {
		t.Fatal("expected SVG payload to be rejected")
	}
	if _, err := SanitizeFeedbackScreenshot([]byte("<html><body>not an image</body></html>")); err == nil {
		t.Fatal("expected HTML payload to be rejected")
	}
	if _, err := SanitizeFeedbackScreenshot(append(makeTestWebPWithEXIF(16, 12, "x", false), []byte("TRAILING")...)); err == nil {
		t.Fatal("expected WebP with trailing polyglot bytes to be rejected")
	}
	// Pixel-bomb PNG IHDR declaring 10000x10000 pixels (100 MP > 25 MP) without allocating 100 MP.
	var bombIHDR [13]byte
	binary.BigEndian.PutUint32(bombIHDR[0:4], 10000)
	binary.BigEndian.PutUint32(bombIHDR[4:8], 10000)
	bombIHDR[8] = 8 // bit depth
	bombIHDR[9] = 2 // RGB
	var bombPNG bytes.Buffer
	bombPNG.Write([]byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a})
	bombPNG.Write(makePNGChunk("IHDR", bombIHDR[:]))
	bombPNG.Write(makePNGChunk("IEND", nil))
	if _, err := SanitizeFeedbackScreenshot(bombPNG.Bytes()); err != errFeedbackImageDimensions {
		t.Fatalf("expected errFeedbackImageDimensions for 10000x10000 PNG bomb, got %v", err)
	}

	// Pixel-bomb WebP VP8L declaring 8193x100 pixels.
	bombWebP := makeTestWebPWithEXIF(8193, 100, "x", false)
	if _, err := SanitizeFeedbackScreenshot(bombWebP); err != errFeedbackImageDimensions {
		t.Fatalf("expected errFeedbackImageDimensions for 8193x100 WebP bomb, got %v", err)
	}

	// Oversized (> 5 MiB) rejected immediately.
	oversized := make([]byte, MaxFeedbackScreenshotBytes+1)
	copy(oversized, []byte{0xff, 0xd8, 0xff})
	if _, err := SanitizeFeedbackScreenshot(oversized); err != errFeedbackImageTooLarge {
		t.Fatalf("expected errFeedbackImageTooLarge, got %v", err)
	}
}

func TestFeedbackSubmitOwnerAccessAuthAndRateLimitIsolation(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	h, entry, _, tokens := newTestFeedbackServer(t, dir, &now, &clockMu)

	// 1. Text-only feedback submission -> 201 Created
	reqText := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "抖音合集在安卓浏览器下载偶发失败，希望排查。",
		"contact":     "user@example.test",
		"locale":      "zh-CN",
		"page":        "home",
	}, "", "", nil)
	recText := httptest.NewRecorder()
	entry.ServeHTTP(recText, reqText)
	if recText.Code != http.StatusCreated {
		t.Fatalf("text submit status=%d want 201 body=%s", recText.Code, recText.Body.String())
	}
	var textEnv struct {
		SchemaVersion string `json:"schema_version"`
		Code          string `json:"code"`
		Data          struct {
			ID            string `json:"id"`
			RetentionDays int    `json:"retention_days"`
			HasScreenshot bool   `json:"has_screenshot"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recText.Body.Bytes(), &textEnv); err != nil {
		t.Fatalf("decode text submit response: %v", err)
	}
	if textEnv.Code != "OK" || !isValidFeedbackID(textEnv.Data.ID) || textEnv.Data.RetentionDays != 30 || textEnv.Data.HasScreenshot {
		t.Fatalf("unexpected text submit payload: %+v", textEnv)
	}

	// 2. Submission with EXIF-bearing JPEG screenshot -> 201 Created, EXIF stripped on disk & 0600 mode
	exifSecret := "SHOULD_BE_STRIPPED_EXIF_42"
	reqImg := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "截图反馈：小红书图集下载按钮无响应。",
		"locale":      "zh-CN",
		"page":        "/xiaohongshu/",
	}, "screenshot", "bug.jpg", makeTestJPEGWithEXIF(t, 40, 30, exifSecret))
	recImg := httptest.NewRecorder()
	entry.ServeHTTP(recImg, reqImg)
	if recImg.Code != http.StatusCreated {
		t.Fatalf("image submit status=%d want 201 body=%s", recImg.Code, recImg.Body.String())
	}
	var imgEnv struct {
		Data struct {
			ID            string `json:"id"`
			HasScreenshot bool   `json:"has_screenshot"`
		} `json:"data"`
	}
	if err := json.Unmarshal(recImg.Body.Bytes(), &imgEnv); err != nil {
		t.Fatalf("decode img submit response: %v", err)
	}
	if !imgEnv.Data.HasScreenshot {
		t.Fatal("expected has_screenshot=true")
	}

	// Verify on-disk file permissions (0600) and zero EXIF secret in persisted image.
	imgDiskPath := filepath.Join(dir, "images", imgEnv.Data.ID+".jpg")
	imgInfo, err := os.Stat(imgDiskPath)
	if err != nil {
		t.Fatalf("stat persisted image: %v", err)
	}
	if imgInfo.Mode().Perm() != 0o600 {
		t.Fatalf("persisted image perm=%o want 0600", imgInfo.Mode().Perm())
	}
	imgDiskBytes, err := os.ReadFile(imgDiskPath)
	if err != nil {
		t.Fatalf("read persisted image: %v", err)
	}
	if bytes.Contains(imgDiskBytes, []byte(exifSecret)) {
		t.Fatal("persisted screenshot leaked EXIF bytes")
	}

	// 3. Forged screenshot (HTML pretending to be .jpg) -> 400 INVALID_INPUT
	reqForged := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "伪造截图测试，服务端必须拦截。",
	}, "screenshot", "fake.jpg", []byte("<html><script>alert(1)</script></html>"))
	recForged := httptest.NewRecorder()
	entry.ServeHTTP(recForged, reqForged)
	if recForged.Code != http.StatusBadRequest {
		t.Fatalf("forged image status=%d want 400 body=%s", recForged.Code, recForged.Body.String())
	}

	// 4. 4th request from same IP immediately hits per-IP feedback burst=3 -> 429 RATE_LIMITED with Retry-After!
	reqBurst4 := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "第 4 条连续提交应该触发轻量防刷限流。",
	}, "", "", nil)
	recBurst4 := httptest.NewRecorder()
	entry.ServeHTTP(recBurst4, reqBurst4)
	if recBurst4.Code != http.StatusTooManyRequests {
		t.Fatalf("4th rapid feedback status=%d want 429 body=%s", recBurst4.Code, recBurst4.Body.String())
	}
	if recBurst4.Header().Get("Retry-After") == "" {
		t.Fatal("429 feedback response missing Retry-After header")
	}
	err429, err := unified.Decode(recBurst4.Body.Bytes())
	if err != nil || unified.ValidateEnvelope(err429) != nil {
		t.Fatalf("429 feedback response not Unified-v1 valid (err=%v): %s", err, recBurst4.Body.String())
	}

	// 5. Isolation proof: same rate-limited IP can STILL call /api/platforms cleanly AND /api/stats parse total stays 0!
	reqPlat := httptest.NewRequest(http.MethodGet, "/api/platforms?schema_version=1.0", nil)
	reqPlat.RemoteAddr = "198.51.100.25:44321"
	recPlat := httptest.NewRecorder()
	entry.ServeHTTP(recPlat, reqPlat)
	if recPlat.Code != http.StatusOK {
		t.Fatalf("feedback 429 leaked into /api/platforms: status=%d", recPlat.Code)
	}
	if got := h.Stats().Snapshot().Requests.Total; got != 0 {
		t.Fatalf("feedback submissions polluted /api/stats requests.total=%d, want 0", got)
	}

	// 6. Cross-site & Honeypot rejections (from a fresh IP)
	reqCross := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "跨站伪造提交必须被拒绝。",
	}, "", "", nil)
	reqCross.RemoteAddr = "198.51.100.30:12345"
	reqCross.Header.Set("Sec-Fetch-Site", "cross-site")
	recCross := httptest.NewRecorder()
	entry.ServeHTTP(recCross, reqCross)
	if recCross.Code != http.StatusForbidden {
		t.Fatalf("cross-site submit status=%d want 403", recCross.Code)
	}

	reqHoney := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "蜜罐字段非空应被拦截。",
		"website":     "https://spam.example.invalid",
	}, "", "", nil)
	reqHoney.RemoteAddr = "198.51.100.31:12345"
	recHoney := httptest.NewRecorder()
	entry.ServeHTTP(recHoney, reqHoney)
	if recHoney.Code != http.StatusBadRequest {
		t.Fatalf("honeypot submit status=%d want 400", recHoney.Code)
	}

	// 7. Owner-only read authorization checks on /api/monitor/feedback and /api/monitor/feedback/screenshot
	for _, target := range []string{
		"/api/monitor/feedback?schema_version=1.0",
		"/api/monitor/feedback/screenshot?schema_version=1.0&id=" + imgEnv.Data.ID,
	} {
		// Anonymous -> 401
		rAnon := httptest.NewRequest(http.MethodGet, target, nil)
		rAnon.RemoteAddr = "198.51.100.40:55555"
		wAnon := httptest.NewRecorder()
		entry.ServeHTTP(wAnon, rAnon)
		if wAnon.Code != http.StatusUnauthorized {
			t.Fatalf("anonymous %s status=%d want 401", target, wAnon.Code)
		}
		// Agent & Friend -> 403
		for _, role := range []string{"agent", "friend"} {
			rRole := httptest.NewRequest(http.MethodGet, target, nil)
			rRole.RemoteAddr = "198.51.100.41:55555"
			rRole.Header.Set("Authorization", "Bearer "+tokens[role])
			wRole := httptest.NewRecorder()
			entry.ServeHTTP(wRole, rRole)
			if wRole.Code != http.StatusForbidden {
				t.Fatalf("role=%s %s status=%d want 403 body=%s", role, target, wRole.Code, wRole.Body.String())
			}
		}
	}

	// 8. Owner reads feedback list -> 200 OK, 2 items, zero local filesystem path leakage
	rList := httptest.NewRequest(http.MethodGet, "/api/monitor/feedback?schema_version=1.0", nil)
	rList.RemoteAddr = "198.51.100.50:55555"
	rList.Header.Set("Authorization", "Bearer "+tokens["owner"])
	wList := httptest.NewRecorder()
	entry.ServeHTTP(wList, rList)
	if wList.Code != http.StatusOK {
		t.Fatalf("owner list status=%d want 200 body=%s", wList.Code, wList.Body.String())
	}
	if strings.Contains(wList.Body.String(), dir) {
		t.Fatal("owner list leaked local filesystem directory path")
	}
	var listEnv struct {
		Code string                `json:"code"`
		Data FeedbackInboxResponse `json:"data"`
	}
	if err := json.Unmarshal(wList.Body.Bytes(), &listEnv); err != nil {
		t.Fatalf("decode owner list: %v", err)
	}
	if !listEnv.Data.Enabled || listEnv.Data.Total != 2 || listEnv.Data.WithScreenshot != 1 || len(listEnv.Data.Items) != 2 {
		t.Fatalf("unexpected owner list data: %+v", listEnv.Data)
	}

	// 9. Owner reads screenshot -> 200 OK with strict sandboxed image headers
	rShot := httptest.NewRequest(http.MethodGet, "/api/monitor/feedback/screenshot?schema_version=1.0&id="+imgEnv.Data.ID, nil)
	rShot.RemoteAddr = "198.51.100.50:55555"
	rShot.Header.Set("Authorization", "Bearer "+tokens["owner"])
	wShot := httptest.NewRecorder()
	entry.ServeHTTP(wShot, rShot)
	if wShot.Code != http.StatusOK {
		t.Fatalf("owner screenshot status=%d want 200 body=%s", wShot.Code, wShot.Body.String())
	}
	if got := wShot.Header().Get("Content-Type"); got != "image/jpeg" {
		t.Fatalf("screenshot Content-Type=%q want image/jpeg", got)
	}
	if got := wShot.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("screenshot X-Content-Type-Options=%q want nosniff", got)
	}
	if got := wShot.Header().Get("Content-Security-Policy"); got != "default-src 'none'; sandbox" {
		t.Fatalf("screenshot CSP=%q want sandbox", got)
	}
	// 10. Symlink defense: a symlink placed inside images/ must never be followed
	symTarget := filepath.Join(t.TempDir(), "outside-secret.txt")
	if err := os.WriteFile(symTarget, []byte("OUTSIDE_SECRET"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	symID := "fb_20261211100000_deadbeefcafe"
	symEntry := FeedbackRecord{
		SchemaVersion: 1,
		ID:            symID,
		CreatedAt:     now.Format(time.RFC3339),
		ExpiresAt:     now.Add(DefaultFeedbackRetention).Format(time.RFC3339),
		Description:   "symlink test entry",
		HasScreenshot: true,
		Screenshot: &FeedbackScreenshotMeta{
			Ext:       "png",
			MIMEType:  "image/png",
			Width:     10,
			Height:    10,
			SizeBytes: 14,
			SHA256:    strings.Repeat("a", 64),
		},
	}
	rawSymEntry, _ := json.Marshal(symEntry)
	if err := os.WriteFile(filepath.Join(dir, "entries", symID+".json"), rawSymEntry, 0o600); err != nil {
		t.Fatalf("write sym entry: %v", err)
	}
	if err := os.Symlink(symTarget, filepath.Join(dir, "images", symID+".png")); err != nil {
		t.Fatalf("create symlink: %v", err)
	}
	rSym := httptest.NewRequest(http.MethodGet, "/api/monitor/feedback/screenshot?schema_version=1.0&id="+symID, nil)
	rSym.RemoteAddr = "198.51.100.50:55555"
	rSym.Header.Set("Authorization", "Bearer "+tokens["owner"])
	wSym := httptest.NewRecorder()
	entry.ServeHTTP(wSym, rSym)
	if wSym.Code != http.StatusNotFound {
		t.Fatalf("symlink screenshot status=%d want 404 body=%s", wSym.Code, wSym.Body.String())
	}

	// 11. Oversized (> 5 MiB) screenshot rejected with 413 PAYLOAD_TOO_LARGE
	oversized := make([]byte, MaxFeedbackScreenshotBytes+64)
	copy(oversized, []byte{0xff, 0xd8, 0xff})
	reqBig := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "超大截图上传必须被 413 拦截。",
	}, "screenshot", "huge.jpg", oversized)
	reqBig.RemoteAddr = "198.51.100.55:55555"
	recBig := httptest.NewRecorder()
	entry.ServeHTTP(recBig, reqBig)
	if recBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized screenshot status=%d want 413 body=%s", recBig.Code, recBig.Body.String())
	}
}

func TestFeedbackStore30DayRetentionAndCapacityProtection(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 11, 1, 8, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	_, entry, store, tokens := newTestFeedbackServer(t, dir, &now, &clockMu)
	store.maxItems = 2

	// Save 2 entries (reaches maxItems=2)
	rec1, err := store.Save(FeedbackSubmission{
		Description: "第一条带截图测试反馈内容。",
		Screenshot:  mustSanitizeTestImage(t, makeTestPNGWithMetadata(t, 20, 20, "s1")),
	})
	if err != nil {
		t.Fatalf("save 1: %v", err)
	}
	_, err = store.Save(FeedbackSubmission{
		Description: "第二条纯文本测试反馈内容。",
	})
	if err != nil {
		t.Fatalf("save 2: %v", err)
	}

	// 3rd active submission while both are unexpired must fail closed with 503 capacity protection
	reqFull := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "第三条应触发容量保护拒绝，不得覆盖已有反馈。",
	}, "screenshot", "extra.png", makeTestPNGWithMetadata(t, 12, 12, "extra"))
	reqFull.RemoteAddr = "198.51.100.60:12345"
	recFull := httptest.NewRecorder()
	entry.ServeHTTP(recFull, reqFull)
	if recFull.Code != http.StatusServiceUnavailable {
		t.Fatalf("capacity full status=%d want 503 body=%s", recFull.Code, recFull.Body.String())
	}
	// Verify no orphaned screenshot file was left behind in images/
	imgs, _ := os.ReadDir(filepath.Join(dir, "images"))
	if len(imgs) != 1 {
		t.Fatalf("expected 1 image file on disk after capacity rejection, got %d", len(imgs))
	}

	// Advance clock by 30 days + 1 minute -> old entries expire and auto-prune!
	clockMu.Lock()
	now = now.Add(30*24*time.Hour + time.Minute)
	clockMu.Unlock()

	rList := httptest.NewRequest(http.MethodGet, "/api/monitor/feedback?schema_version=1.0", nil)
	rList.RemoteAddr = "198.51.100.61:12345"
	rList.Header.Set("Authorization", "Bearer "+tokens["owner"])
	wList := httptest.NewRecorder()
	entry.ServeHTTP(wList, rList)
	if wList.Code != http.StatusOK {
		t.Fatalf("list after 30d status=%d", wList.Code)
	}
	var inbox struct {
		Data FeedbackInboxResponse `json:"data"`
	}
	if err := json.Unmarshal(wList.Body.Bytes(), &inbox); err != nil {
		t.Fatalf("decode inbox: %v", err)
	}
	if inbox.Data.Total != 0 || inbox.Data.UsedBytes != 0 {
		t.Fatalf("expected all expired entries pruned after 30d, got total=%d usedBytes=%d", inbox.Data.Total, inbox.Data.UsedBytes)
	}
	// Expired screenshot must be gone on disk & return 404
	if _, err := os.Stat(filepath.Join(dir, "images", rec1.ID+".png")); !os.IsNotExist(err) {
		t.Fatalf("expected expired screenshot removed from disk, err=%v", err)
	}

	// After expiry reclaimed quota, new submission succeeds cleanly!
	reqAfter := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "30 天清理释放配额后应可正常重新提交。",
	}, "", "", nil)
	reqAfter.RemoteAddr = "198.51.100.62:12345"
	recAfter := httptest.NewRecorder()
	entry.ServeHTTP(recAfter, reqAfter)
	if recAfter.Code != http.StatusCreated {
		t.Fatalf("submit after expiry status=%d want 201 body=%s", recAfter.Code, recAfter.Body.String())
	}
}

func TestFeedbackDisabledModeGracefulColdStart(t *testing.T) {
	now := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	_, entry, _, tokens := newTestFeedbackServer(t, "", &now, &clockMu)

	// POST /api/feedback returns 503 SERVICE_NOT_CONFIGURED
	reqSub := makeMultipartFeedbackRequest(t, "/api/feedback?schema_version=1.0", map[string]string{
		"description": "未配置存储目录时应优雅返回 503。",
	}, "", "", nil)
	recSub := httptest.NewRecorder()
	entry.ServeHTTP(recSub, reqSub)
	if recSub.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled submit status=%d want 503", recSub.Code)
	}

	// GET /api/monitor/feedback returns 200 enabled=false
	reqList := httptest.NewRequest(http.MethodGet, "/api/monitor/feedback?schema_version=1.0", nil)
	reqList.RemoteAddr = "198.51.100.70:12345"
	reqList.Header.Set("Authorization", "Bearer "+tokens["owner"])
	recList := httptest.NewRecorder()
	entry.ServeHTTP(recList, reqList)
	if recList.Code != http.StatusOK {
		t.Fatalf("disabled monitor list status=%d want 200", recList.Code)
	}
	var env struct {
		Data FeedbackInboxResponse `json:"data"`
	}
	if err := json.Unmarshal(recList.Body.Bytes(), &env); err != nil {
		t.Fatalf("decode disabled monitor list: %v", err)
	}
	if env.Data.Enabled || len(env.Data.Items) != 0 {
		t.Fatalf("unexpected disabled inbox payload: %+v", env.Data)
	}
}

func mustSanitizeTestImage(t *testing.T, raw []byte) *sanitizedFeedbackImage {
	t.Helper()
	img, err := SanitizeFeedbackScreenshot(raw)
	if err != nil {
		t.Fatalf("SanitizeFeedbackScreenshot: %v", err)
	}
	return &img
}

func buildMultipartFeedbackPayload(t *testing.T, fields map[string]string, fileField, fileName string, fileBytes []byte) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)
	for k, v := range fields {
		if err := mw.WriteField(k, v); err != nil {
			t.Fatalf("WriteField %s: %v", k, err)
		}
	}
	if fileField != "" {
		fw, err := mw.CreateFormFile(fileField, fileName)
		if err != nil {
			t.Fatalf("CreateFormFile: %v", err)
		}
		if _, err := fw.Write(fileBytes); err != nil {
			t.Fatalf("write file bytes: %v", err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart: %v", err)
	}
	return buf.Bytes(), mw.FormDataContentType()
}

func TestFeedbackPerRouteReadTimeoutAnd408Classification(t *testing.T) {
	// 1. Real http.Server with a tight global ReadTimeout (80ms) proves:
	//    - A slow valid multipart upload (240ms > 80ms) to POST /api/feedback succeeds (201)
	//      because serveFeedbackSubmit extends only its per-route read deadline after admission.
	//    - Keep-alive connection reuse works cleanly after the successful upload.
	//    - Another route on the exact same http.Server still hits the untouched 80ms ReadTimeout.
	t.Run("slow_valid_upload_exceeds_global_read_timeout_and_preserves_keepalive", func(t *testing.T) {
		dir := t.TempDir()
		now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
		var clockMu sync.Mutex
		h, entry, _, _ := newTestFeedbackServer(t, dir, &now, &clockMu)
		h.feedbackReadTimeout = 1500 * time.Millisecond

		globalReadTimedOut := make(chan bool, 1)
		rootHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/__probe-global-read-timeout" {
				_, err := io.ReadAll(r.Body)
				globalReadTimedOut <- isRequestBodyTimeoutError(err)
				if err != nil {
					w.Header().Set("Connection", "close")
					w.WriteHeader(http.StatusRequestTimeout)
					return
				}
				w.WriteHeader(http.StatusNoContent)
				return
			}
			entry.ServeHTTP(w, r)
		})

		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen: %v", err)
		}
		srv := &http.Server{
			Handler:           rootHandler,
			ReadHeaderTimeout: 2 * time.Second,
			ReadTimeout:       80 * time.Millisecond,
			WriteTimeout:      5 * time.Second,
		}
		go func() { _ = srv.Serve(ln) }()
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_ = srv.Shutdown(ctx)
		})

		// First prove the server's global 80ms ReadTimeout really fires on non-feedback routes.
		probeConn, err := net.DialTimeout("tcp", ln.Addr().String(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial probe: %v", err)
		}
		_, _ = fmt.Fprintf(probeConn, "POST /__probe-global-read-timeout HTTP/1.1\r\nHost: %s\r\nContent-Length: 2048\r\n\r\nhello", ln.Addr().String())
		select {
		case timedOut := <-globalReadTimedOut:
			if !timedOut {
				t.Fatal("expected non-feedback route to hit global 80ms http.Server.ReadTimeout")
			}
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for non-feedback global ReadTimeout check")
		}
		_ = probeConn.Close()

		// Now trickle a valid multipart PNG upload over 240ms (> 80ms global ReadTimeout).
		pngWithExif := makeTestPNGWithMetadata(t, 40, 30, "SLOW_UPLOAD_EXIF_SECRET")
		bodyBytes, contentType := buildMultipartFeedbackPayload(t, map[string]string{
			"description": "弱网分片上传截图应正常成功且保留 keep-alive。",
			"locale":      "zh-CN",
			"page":        "home",
		}, "screenshot", "slow.png", pngWithExif)

		conn, err := net.DialTimeout("tcp", ln.Addr().String(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial feedback: %v", err)
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(4 * time.Second))

		header := fmt.Sprintf(
			"POST /api/feedback?schema_version=1.0 HTTP/1.1\r\nHost: %s\r\nContent-Type: %s\r\nContent-Length: %d\r\n\r\n",
			ln.Addr().String(), contentType, len(bodyBytes),
		)
		if _, err := conn.Write([]byte(header)); err != nil {
			t.Fatalf("write header: %v", err)
		}
		chunks := 4
		chunkSize := (len(bodyBytes) + chunks - 1) / chunks
		for i := 0; i < len(bodyBytes); i += chunkSize {
			end := min(i+chunkSize, len(bodyBytes))
			if i > 0 {
				time.Sleep(65 * time.Millisecond)
			}
			if _, err := conn.Write(bodyBytes[i:end]); err != nil {
				t.Fatalf("write body chunk: %v", err)
			}
		}

		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodPost})
		if err != nil {
			t.Fatalf("ReadResponse 1: %v", err)
		}
		rawResp, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("slow valid upload status=%d want 201 body=%s", resp.StatusCode, string(rawResp))
		}
		decoded, err := unified.Decode(rawResp)
		if err != nil {
			t.Fatalf("decode 201 receipt: err=%v body=%s", err, string(rawResp))
		}
		dataObj := unified.Map(decoded["data"])
		recID := unified.Str(dataObj["id"])
		if unified.Str(decoded["code"]) != "OK" || unified.Str(decoded["schema_version"]) != unified.SchemaVersion || !isValidFeedbackID(recID) {
			t.Fatalf("unexpected 201 receipt: %s", string(rawResp))
		}
		if hasShot, _ := dataObj["has_screenshot"].(bool); !hasShot {
			t.Fatalf("expected has_screenshot=true in 201 receipt: %s", string(rawResp))
		}
		savedImg, err := os.ReadFile(filepath.Join(dir, "images", recID+".png"))
		if err != nil {
			t.Fatalf("read saved slow-uploaded screenshot: %v", err)
		}
		if bytes.Contains(savedImg, []byte("SLOW_UPLOAD_EXIF_SECRET")) {
			t.Fatal("EXIF metadata leaked into saved PNG after slow upload")
		}

		// Reuse the same HTTP/1.1 keep-alive connection for GET /healthz to prove deadline reset.
		if _, err := fmt.Fprintf(conn, "GET /healthz HTTP/1.1\r\nHost: %s\r\n\r\n", ln.Addr().String()); err != nil {
			t.Fatalf("write keep-alive healthz: %v", err)
		}
		resp2, err := http.ReadResponse(br, &http.Request{Method: http.MethodGet})
		if err != nil {
			t.Fatalf("ReadResponse keep-alive healthz: %v", err)
		}
		_, _ = io.ReadAll(resp2.Body)
		_ = resp2.Body.Close()
		if resp2.StatusCode != http.StatusOK {
			t.Fatalf("keep-alive healthz status=%d want 200", resp2.StatusCode)
		}
	})

	// 2. Real http.Server proves stalled upload past per-route feedbackReadTimeout returns
	//    HTTP 408 (UPSTREAM_TIMEOUT, retryable=true, Connection: close) instead of 400,
	//    while a non-timeout premature EOF still returns HTTP 400 (INVALID_INPUT).
	t.Run("stalled_upload_returns_408_and_closes_http1_while_eof_returns_400", func(t *testing.T) {
		dir := t.TempDir()
		now := time.Date(2026, 12, 11, 12, 5, 0, 0, time.UTC)
		var clockMu sync.Mutex
		h, entry, _, _ := newTestFeedbackServer(t, dir, &now, &clockMu)
		h.feedbackReadTimeout = 120 * time.Millisecond

		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen: %v", err)
		}
		srv := &http.Server{
			Handler:           entry,
			ReadHeaderTimeout: 2 * time.Second,
			ReadTimeout:       5 * time.Second,
			WriteTimeout:      5 * time.Second,
		}
		go func() { _ = srv.Serve(ln) }()
		t.Cleanup(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_ = srv.Shutdown(ctx)
		})

		// Case A: Client sends partial multipart body and stalls past 120ms -> 408 UPSTREAM_TIMEOUT + Connection: close
		conn, err := net.DialTimeout("tcp", ln.Addr().String(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial stall: %v", err)
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(3 * time.Second))

		partial := "--stalledboundary\r\nContent-Disposition: form-data; name=\"description\"\r\n\r\npartial text"
		reqHeader := fmt.Sprintf(
			"POST /api/feedback?schema_version=1.0 HTTP/1.1\r\nHost: %s\r\nContent-Type: multipart/form-data; boundary=stalledboundary\r\nContent-Length: 4096\r\n\r\n%s",
			ln.Addr().String(), partial,
		)
		start := time.Now()
		if _, err := conn.Write([]byte(reqHeader)); err != nil {
			t.Fatalf("write stalled request: %v", err)
		}

		br := bufio.NewReader(conn)
		resp, err := http.ReadResponse(br, &http.Request{Method: http.MethodPost})
		if err != nil {
			t.Fatalf("ReadResponse 408: %v", err)
		}
		raw408, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		elapsed := time.Since(start)
		if resp.StatusCode != http.StatusRequestTimeout {
			t.Fatalf("stalled upload status=%d want 408 body=%s (elapsed=%v)", resp.StatusCode, string(raw408), elapsed)
		}
		if elapsed > 1500*time.Millisecond {
			t.Fatalf("expected 408 promptly around 120ms, took %v", elapsed)
		}
		if !resp.Close && !strings.EqualFold(resp.Header.Get("Connection"), "close") {
			t.Fatalf("expected HTTP/1.1 408 to close connection, got headers=%v", resp.Header)
		}
		decoded408, err := unified.Decode(raw408)
		if err != nil {
			t.Fatalf("decode 408 envelope: %v body=%s", err, string(raw408))
		}
		if err := unified.ValidateEnvelope(decoded408); err != nil {
			t.Fatalf("408 envelope failed Unified-v1 validation: %v body=%s", err, string(raw408))
		}
		if unified.Str(decoded408["code"]) != "UPSTREAM_TIMEOUT" {
			t.Fatalf("408 code=%q want UPSTREAM_TIMEOUT", unified.Str(decoded408["code"]))
		}
		errObj := unified.Map(decoded408["error"])
		if retryable, _ := errObj["retryable"].(bool); !retryable {
			t.Fatalf("408 error.retryable=%v want true", errObj["retryable"])
		}
		if !strings.Contains(unified.Str(errObj["message"]), "上传超时") {
			t.Fatalf("408 message=%q should explain upload timeout", unified.Str(errObj["message"]))
		}
		// Server must close the HTTP/1.1 socket promptly rather than blocking to drain unread bytes.
		var tail [1]byte
		_ = conn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		if n, readErr := br.Read(tail[:]); n != 0 || !errors.Is(readErr, io.EOF) {
			t.Fatalf("expected server to close HTTP/1.1 socket after 408, got n=%d err=%v", n, readErr)
		}

		// Case B: Client sends malformed truncated multipart and closes write-half immediately (EOF, NOT timeout) -> 400 INVALID_INPUT + Connection: close
		eofConn, err := net.DialTimeout("tcp", ln.Addr().String(), 2*time.Second)
		if err != nil {
			t.Fatalf("dial eof: %v", err)
		}
		defer eofConn.Close()
		_ = eofConn.SetDeadline(time.Now().Add(3 * time.Second))
		if _, err := eofConn.Write([]byte(reqHeader)); err != nil {
			t.Fatalf("write eof request: %v", err)
		}
		if tcpConn, ok := eofConn.(*net.TCPConn); ok {
			_ = tcpConn.CloseWrite()
		}
		respEOF, err := http.ReadResponse(bufio.NewReader(eofConn), &http.Request{Method: http.MethodPost})
		if err != nil {
			t.Fatalf("ReadResponse 400 EOF: %v", err)
		}
		raw400, _ := io.ReadAll(respEOF.Body)
		_ = respEOF.Body.Close()
		if respEOF.StatusCode != http.StatusBadRequest {
			t.Fatalf("truncated EOF status=%d want 400 body=%s", respEOF.StatusCode, string(raw400))
		}
		if !respEOF.Close && !strings.EqualFold(respEOF.Header.Get("Connection"), "close") {
			t.Fatalf("expected HTTP/1.1 400 malformed body to set Connection: close")
		}
		decoded400, err := unified.Decode(raw400)
		if err != nil || unified.ValidateEnvelope(decoded400) != nil || unified.Str(decoded400["code"]) != "INVALID_INPUT" {
			t.Fatalf("unexpected 400 EOF envelope: err=%v body=%s", err, string(raw400))
		}
	})
}

func makeTestTIFFOrientation(bigEndian bool, orientation uint16, extraMarker string) []byte {
	var bo binary.ByteOrder = binary.LittleEndian
	hdr := []byte{'I', 'I'}
	if bigEndian {
		bo = binary.BigEndian
		hdr = []byte{'M', 'M'}
	}
	// Header (8B) + IFD0 count (2B) + 2 entries (24B) + nextIFD (4B) + marker
	buf := make([]byte, 8+2+24+4)
	copy(buf[0:2], hdr)
	bo.PutUint16(buf[2:4], 42)
	bo.PutUint32(buf[4:8], 8) // IFD0 offset
	bo.PutUint16(buf[8:10], 2)
	// Entry 0: unrelated Make tag (0x010F)
	bo.PutUint16(buf[10:12], 0x010f)
	bo.PutUint16(buf[12:14], 2) // ASCII
	bo.PutUint32(buf[14:18], 4)
	copy(buf[18:22], "CAM\x00")
	// Entry 1: Orientation tag (0x0112), SHORT (3), count=1
	bo.PutUint16(buf[22:24], 0x0112)
	bo.PutUint16(buf[24:26], 3)
	bo.PutUint32(buf[26:30], 1)
	bo.PutUint16(buf[30:32], orientation)
	if extraMarker != "" {
		buf = append(buf, []byte(extraMarker)...)
	}
	return buf
}

func makeQuadrantTestImage(w, h int) *image.NRGBA {
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	// Four pure, easily distinguishable quadrant colors:
	// TL = Red (240, 20, 20), TR = Green (20, 220, 20), BL = Blue (20, 40, 240), BR = Yellow (240, 230, 20)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			var c color.NRGBA
			switch {
			case x < w/2 && y < h/2:
				c = color.NRGBA{R: 240, G: 20, B: 20, A: 255}
			case x >= w/2 && y < h/2:
				c = color.NRGBA{R: 20, G: 220, B: 20, A: 255}
			case x < w/2 && y >= h/2:
				c = color.NRGBA{R: 20, G: 40, B: 240, A: 255}
			default:
				c = color.NRGBA{R: 240, G: 230, B: 20, A: 180}
			}
			img.SetNRGBA(x, y, c)
		}
	}
	return img
}

func classifyQuadrantColor(c color.Color) string {
	r16, g16, b16, _ := c.RGBA()
	r, g, b := r16>>8, g16>>8, b16>>8
	switch {
	case r > 180 && g < 100 && b < 100:
		return "R"
	case r < 100 && g > 160 && b < 100:
		return "G"
	case r < 100 && g < 110 && b > 170:
		return "B"
	case r > 140 && g > 140 && b < 80:
		return "Y"
	default:
		return fmt.Sprintf("?(%d,%d,%d)", r, g, b)
	}
}

func TestSanitizeFeedbackScreenshotAppliesEXIFOrientationForJPEGAndPNG(t *testing.T) {
	// Source image is 64x32 landscape with quadrants:
	// TL=R, TR=G
	// BL=B, BR=Y
	src := makeQuadrantTestImage(64, 32)
	var baseJPEG bytes.Buffer
	if err := jpeg.Encode(&baseJPEG, src, &jpeg.Options{Quality: 98}); err != nil {
		t.Fatalf("jpeg.Encode: %v", err)
	}
	rawBase := baseJPEG.Bytes()

	// Expected upright [TL, TR, BL, BR] quadrant labels and dimensions after applying each EXIF orientation 1..8
	cases := []struct {
		orient     uint16
		bigEndian  bool
		prependXMP bool
		wantW      int
		wantH      int
		wantQuads  [4]string // TL, TR, BL, BR
	}{
		{1, false, false, 64, 32, [4]string{"R", "G", "B", "Y"}},
		{2, true, false, 64, 32, [4]string{"G", "R", "Y", "B"}},
		{3, false, false, 64, 32, [4]string{"Y", "B", "G", "R"}},
		{4, true, false, 64, 32, [4]string{"B", "Y", "R", "G"}},
		{5, false, false, 32, 64, [4]string{"R", "B", "G", "Y"}},
		{6, true, true, 32, 64, [4]string{"B", "R", "Y", "G"}}, // Portrait 90 CW + XMP APP1 before Exif APP1
		{7, false, false, 32, 64, [4]string{"Y", "G", "B", "R"}},
		{8, true, false, 32, 64, [4]string{"G", "Y", "R", "B"}}, // Portrait 90 CCW
	}

	for _, tc := range cases {
		t.Run(fmt.Sprintf("jpeg_orientation_%d", tc.orient), func(t *testing.T) {
			secret := fmt.Sprintf("GPS_ORIENT_SECRET_%d", tc.orient)
			tiff := makeTestTIFFOrientation(tc.bigEndian, tc.orient, secret)
			exifPayload := append([]byte("Exif\x00\x00"), tiff...)

			var withMeta bytes.Buffer
			withMeta.Write(rawBase[:2]) // SOI
			if tc.prependXMP {
				xmp := []byte("http://ns.adobe.com/xap/1.0/\x00<x:xmpmeta/>")
				xmpLen := uint16(len(xmp) + 2)
				withMeta.Write([]byte{0xff, 0xe1, byte(xmpLen >> 8), byte(xmpLen)})
				withMeta.Write(xmp)
			}
			segLen := uint16(len(exifPayload) + 2)
			withMeta.Write([]byte{0xff, 0xe1, byte(segLen >> 8), byte(segLen)})
			withMeta.Write(exifPayload)
			withMeta.Write(rawBase[2:])

			out, err := SanitizeFeedbackScreenshot(withMeta.Bytes())
			if err != nil {
				t.Fatalf("SanitizeFeedbackScreenshot(orient=%d): %v", tc.orient, err)
			}
			if out.Width != tc.wantW || out.Height != tc.wantH {
				t.Fatalf("orient=%d dims=%dx%d want %dx%d", tc.orient, out.Width, out.Height, tc.wantW, tc.wantH)
			}
			if bytes.Contains(out.Data, []byte(secret)) {
				t.Fatalf("orient=%d leaked EXIF secret after re-encode", tc.orient)
			}
			if gotAfter := extractJPEGExifOrientation(out.Data); gotAfter != 1 {
				t.Fatalf("orient=%d sanitized output still carries EXIF orientation=%d", tc.orient, gotAfter)
			}
			decoded, err := jpeg.Decode(bytes.NewReader(out.Data))
			if err != nil {
				t.Fatalf("decode sanitized jpeg: %v", err)
			}
			dw, dh := decoded.Bounds().Dx(), decoded.Bounds().Dy()
			if dw != tc.wantW || dh != tc.wantH {
				t.Fatalf("decoded dims=%dx%d want %dx%d", dw, dh, tc.wantW, tc.wantH)
			}
			gotQuads := [4]string{
				classifyQuadrantColor(decoded.At(dw/4, dh/4)),
				classifyQuadrantColor(decoded.At(3*dw/4, dh/4)),
				classifyQuadrantColor(decoded.At(dw/4, 3*dh/4)),
				classifyQuadrantColor(decoded.At(3*dw/4, 3*dh/4)),
			}
			if gotQuads != tc.wantQuads {
				t.Fatalf("orient=%d quadrants=%v want %v", tc.orient, gotQuads, tc.wantQuads)
			}
		})
	}

	// PNG eXIf orientation (6 = 90 CW, transparent NRGBA preserved, eXIf chunk stripped)
	t.Run("png_exif_orientation_6_preserves_alpha_and_strips_chunk", func(t *testing.T) {
		var basePNG bytes.Buffer
		if err := png.Encode(&basePNG, src); err != nil {
			t.Fatalf("png.Encode: %v", err)
		}
		rawPNG := basePNG.Bytes()
		// Insert eXIf chunk right after PNG signature (8B) + IHDR chunk (25B = 4+4+13+4)
		tiff := makeTestTIFFOrientation(false, 6, "PNG_ORIENT_EXIF_SECRET")
		exifChunk := makePNGChunk("eXIf", tiff)
		var withExif bytes.Buffer
		withExif.Write(rawPNG[:33])
		withExif.Write(exifChunk)
		withExif.Write(rawPNG[33:])

		out, err := SanitizeFeedbackScreenshot(withExif.Bytes())
		if err != nil {
			t.Fatalf("SanitizeFeedbackScreenshot(png orient 6): %v", err)
		}
		if out.Width != 32 || out.Height != 64 {
			t.Fatalf("png orient=6 dims=%dx%d want 32x64", out.Width, out.Height)
		}
		if bytes.Contains(out.Data, []byte("PNG_ORIENT_EXIF_SECRET")) || bytes.Contains(out.Data, []byte("eXIf")) {
			t.Fatal("sanitized PNG still contains eXIf metadata")
		}
		decoded, err := png.Decode(bytes.NewReader(out.Data))
		if err != nil {
			t.Fatalf("decode sanitized png: %v", err)
		}
		// Original BR (Yellow with alpha=180) moves to BL (dw/4, 3*dh/4) under 90 CW!
		_, _, _, a16 := decoded.At(8, 48).RGBA()
		if a8 := a16 >> 8; a8 < 170 || a8 > 190 {
			t.Fatalf("expected translucent alpha ~180 preserved at rotated BL quadrant, got %d", a8)
		}
		if got := classifyQuadrantColor(decoded.At(8, 16)); got != "B" {
			t.Fatalf("png orient=6 TL quadrant=%q want B", got)
		}
	})

	// Malformed / adversarial EXIF payloads never panic and safely default to orientation 1
	t.Run("malformed_exif_headers_fail_safe_to_normal", func(t *testing.T) {
		malformedPayloads := [][]byte{
			[]byte("Exif\x00\x00II"),                                                // truncated
			[]byte("Exif\x00\x00XX\x00\x2a\x00\x00\x00\x08"),                        // bad byte order
			[]byte("Exif\x00\x00MM\x00\x99\x00\x00\x00\x08"),                        // bad TIFF magic
			[]byte("Exif\x00\x00MM\x00\x2a\xff\xff\xff\xff"),                        // huge OOB IFD0 offset
			[]byte("Exif\x00\x00II\x2a\x00\x08\x00\x00\x00\xff\xff\x12\x01"),        // huge count, truncated entry
			append([]byte("Exif\x00\x00"), makeTestTIFFOrientation(true, 9, "")...), // out-of-range orientation 9
		}
		for i, payload := range malformedPayloads {
			var withBad bytes.Buffer
			withBad.Write(rawBase[:2])
			segLen := uint16(len(payload) + 2)
			withBad.Write([]byte{0xff, 0xe1, byte(segLen >> 8), byte(segLen)})
			withBad.Write(payload)
			withBad.Write(rawBase[2:])

			out, err := SanitizeFeedbackScreenshot(withBad.Bytes())
			if err != nil {
				t.Fatalf("malformed case %d unexpectedly failed: %v", i, err)
			}
			if out.Width != 64 || out.Height != 32 {
				t.Fatalf("malformed case %d dims=%dx%d want 64x32", i, out.Width, out.Height)
			}
		}
	})
}
