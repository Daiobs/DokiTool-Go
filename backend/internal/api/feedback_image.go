package api

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"image"
	"image/jpeg"
	"image/png"
)

const (
	// MaxFeedbackScreenshotBytes caps a single uploaded feedback screenshot at 5 MiB.
	MaxFeedbackScreenshotBytes = 5 << 20

	// MaxFeedbackRequestBytes caps the complete multipart/form-data feedback request at 6 MiB
	// (5 MiB image + text fields + multipart framing overhead), matching Caddy @feedback_submit.
	MaxFeedbackRequestBytes = 6 << 20

	// MaxFeedbackImageDimension bounds width and height before decoding full pixels.
	MaxFeedbackImageDimension = 8192

	// MaxFeedbackImagePixels bounds width*height (~25 MP) to prevent decompression bombs.
	MaxFeedbackImagePixels = 25_000_000
)

var (
	errFeedbackImageTooLarge   = errors.New("feedback screenshot exceeds 5 MiB limit")
	errFeedbackImageInvalid    = errors.New("feedback screenshot must be a valid JPG, PNG, or WebP image")
	errFeedbackImageDimensions = errors.New("feedback screenshot dimensions exceed safety limits")
)

type sanitizedFeedbackImage struct {
	Data     []byte
	Ext      string // "jpg", "png", or "webp"
	MIMEType string // "image/jpeg", "image/png", or "image/webp"
	Width    int
	Height   int
	SHA256   string
}

func validFeedbackImageDimensions(w, h int) bool {
	if w < 1 || h < 1 || w > MaxFeedbackImageDimension || h > MaxFeedbackImageDimension {
		return false
	}
	return int64(w)*int64(h) <= MaxFeedbackImagePixels
}

// SanitizeFeedbackScreenshot strictly detects true image format by magic bytes (never
// trusting MIME headers or filenames), enforces pixel-bomb bounds BEFORE decoding,
// strips all EXIF / XMP / ICC / comment / trailing polyglot metadata, and returns
// freshly re-encoded (JPEG/PNG) or canonical chunk-rebuilt (WebP) bytes.
func SanitizeFeedbackScreenshot(raw []byte) (sanitizedFeedbackImage, error) {
	if len(raw) == 0 {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
	if len(raw) > MaxFeedbackScreenshotBytes {
		return sanitizedFeedbackImage{}, errFeedbackImageTooLarge
	}

	switch {
	case len(raw) >= 3 && raw[0] == 0xff && raw[1] == 0xd8 && raw[2] == 0xff:
		return sanitizeJPEGFeedbackScreenshot(raw)
	case len(raw) >= 8 && bytes.Equal(raw[:8], []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}):
		return sanitizePNGFeedbackScreenshot(raw)
	case len(raw) >= 12 && bytes.Equal(raw[0:4], []byte("RIFF")) && bytes.Equal(raw[8:12], []byte("WEBP")):
		return sanitizeWebPFeedbackScreenshot(raw)
	default:
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
}

func finalizeSanitizedImage(data []byte, ext, mimeType string, w, h int) (sanitizedFeedbackImage, error) {
	if len(data) == 0 {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
	if len(data) > MaxFeedbackScreenshotBytes {
		return sanitizedFeedbackImage{}, errFeedbackImageTooLarge
	}
	sum := sha256.Sum256(data)
	return sanitizedFeedbackImage{
		Data:     data,
		Ext:      ext,
		MIMEType: mimeType,
		Width:    w,
		Height:   h,
		SHA256:   hex.EncodeToString(sum[:]),
	}, nil
}

func sanitizeJPEGFeedbackScreenshot(raw []byte) (sanitizedFeedbackImage, error) {
	cfg, err := jpeg.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
	if !validFeedbackImageDimensions(cfg.Width, cfg.Height) {
		return sanitizedFeedbackImage{}, errFeedbackImageDimensions
	}
	img, err := jpeg.Decode(bytes.NewReader(raw))
	if err != nil {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if !validFeedbackImageDimensions(w, h) {
		return sanitizedFeedbackImage{}, errFeedbackImageDimensions
	}
	for _, quality := range []int{88, 78} {
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: quality}); err != nil {
			return sanitizedFeedbackImage{}, errFeedbackImageInvalid
		}
		if buf.Len() <= MaxFeedbackScreenshotBytes {
			return finalizeSanitizedImage(buf.Bytes(), "jpg", "image/jpeg", w, h)
		}
	}
	return sanitizedFeedbackImage{}, errFeedbackImageTooLarge
}

func sanitizePNGFeedbackScreenshot(raw []byte) (sanitizedFeedbackImage, error) {
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
	if !validFeedbackImageDimensions(cfg.Width, cfg.Height) {
		return sanitizedFeedbackImage{}, errFeedbackImageDimensions
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
	bounds := img.Bounds()
	w, h := bounds.Dx(), bounds.Dy()
	if !validFeedbackImageDimensions(w, h) {
		return sanitizedFeedbackImage{}, errFeedbackImageDimensions
	}
	for _, level := range []png.CompressionLevel{png.DefaultCompression, png.BestCompression} {
		var buf bytes.Buffer
		enc := png.Encoder{CompressionLevel: level}
		if err := enc.Encode(&buf, img); err != nil {
			return sanitizedFeedbackImage{}, errFeedbackImageInvalid
		}
		if buf.Len() <= MaxFeedbackScreenshotBytes {
			return finalizeSanitizedImage(buf.Bytes(), "png", "image/png", w, h)
		}
	}
	// If a pathological lossless PNG re-encodes above 5 MiB, try JPEG only when opaque; otherwise fail closed.
	if opaque, ok := img.(interface{ Opaque() bool }); ok && opaque.Opaque() {
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 85}); err == nil && buf.Len() <= MaxFeedbackScreenshotBytes {
			return finalizeSanitizedImage(buf.Bytes(), "jpg", "image/jpeg", w, h)
		}
	}
	return sanitizedFeedbackImage{}, errFeedbackImageTooLarge
}

// sanitizeWebPFeedbackScreenshot validates a still WebP container per RFC 9649
// with zero external dependencies, enforces pixel-bomb dimension checks from the
// VP8 / VP8L bitstream headers, rejects animated WebP, unknown chunks, and trailing
// polyglot bytes, and rebuilds a clean minimal RIFF/WEBP container stripping all
// EXIF, XMP, and ICCP metadata chunks.
func sanitizeWebPFeedbackScreenshot(raw []byte) (sanitizedFeedbackImage, error) {
	if len(raw) < 20 {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
	riffSize := binary.LittleEndian.Uint32(raw[4:8])
	if uint64(riffSize)+8 != uint64(len(raw)) {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}

	var (
		hasVP8X    bool
		vp8xWidth  int
		vp8xHeight int
		vp8xAlpha  bool
		alphData   []byte
		imageTag   string
		imageData  []byte
		imgWidth   int
		imgHeight  int
	)

	offset := 12
	for offset < len(raw) {
		if offset+8 > len(raw) {
			return sanitizedFeedbackImage{}, errFeedbackImageInvalid
		}
		fourCC := string(raw[offset : offset+4])
		chunkSize := binary.LittleEndian.Uint32(raw[offset+4 : offset+8])
		payloadStart := offset + 8
		payloadEnd := payloadStart + int(chunkSize)
		if payloadEnd < payloadStart || payloadEnd > len(raw) {
			return sanitizedFeedbackImage{}, errFeedbackImageInvalid
		}
		paddedEnd := payloadEnd
		if chunkSize%2 == 1 {
			if payloadEnd >= len(raw) || raw[payloadEnd] != 0x00 {
				return sanitizedFeedbackImage{}, errFeedbackImageInvalid
			}
			paddedEnd++
		}
		payload := raw[payloadStart:payloadEnd]

		switch fourCC {
		case "VP8X":
			if hasVP8X || offset != 12 || len(payload) != 10 {
				return sanitizedFeedbackImage{}, errFeedbackImageInvalid
			}
			flags := payload[0]
			// Reserved bits (bits 6-7 and bit 0) and ANIM flag (bit 1) must be zero.
			if flags&0xc3 != 0 || payload[1] != 0 || payload[2] != 0 || payload[3] != 0 {
				return sanitizedFeedbackImage{}, errFeedbackImageInvalid
			}
			vp8xAlpha = (flags & 0x10) != 0
			vp8xWidth = int(uint32(payload[4])|uint32(payload[5])<<8|uint32(payload[6])<<16) + 1
			vp8xHeight = int(uint32(payload[7])|uint32(payload[8])<<8|uint32(payload[9])<<16) + 1
			if !validFeedbackImageDimensions(vp8xWidth, vp8xHeight) {
				return sanitizedFeedbackImage{}, errFeedbackImageDimensions
			}
			hasVP8X = true

		case "ALPH":
			if len(alphData) > 0 || imageTag != "" || len(payload) < 2 {
				return sanitizedFeedbackImage{}, errFeedbackImageInvalid
			}
			alphData = payload

		case "VP8 ":
			if imageTag != "" {
				return sanitizedFeedbackImage{}, errFeedbackImageInvalid
			}
			w, h, err := parseVP8KeyframeDimensions(payload)
			if err != nil {
				return sanitizedFeedbackImage{}, err
			}
			imageTag = "VP8 "
			imageData = payload
			imgWidth, imgHeight = w, h

		case "VP8L":
			if imageTag != "" || len(alphData) > 0 {
				return sanitizedFeedbackImage{}, errFeedbackImageInvalid
			}
			w, h, err := parseVP8LDimensions(payload)
			if err != nil {
				return sanitizedFeedbackImage{}, err
			}
			imageTag = "VP8L"
			imageData = payload
			imgWidth, imgHeight = w, h

		case "EXIF", "XMP ", "ICCP":
			// Metadata chunks are strictly stripped during rebuild.

		default:
			// Reject ANIM, ANMF, and any unknown/trailing polyglot chunks.
			return sanitizedFeedbackImage{}, errFeedbackImageInvalid
		}

		offset = paddedEnd
	}

	if imageTag == "" {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
	if hasVP8X && (vp8xWidth != imgWidth || vp8xHeight != imgHeight) {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}
	if len(alphData) > 0 {
		if imageTag != "VP8 " {
			return sanitizedFeedbackImage{}, errFeedbackImageInvalid
		}
		if err := validateWebPAlphaChunk(alphData, imgWidth, imgHeight); err != nil {
			return sanitizedFeedbackImage{}, err
		}
	} else if hasVP8X && vp8xAlpha && imageTag == "VP8 " {
		return sanitizedFeedbackImage{}, errFeedbackImageInvalid
	}

	// Rebuild minimal canonical RIFF/WEBP container without any metadata chunks.
	var body bytes.Buffer
	body.WriteString("WEBP")
	if len(alphData) > 0 {
		var vp8x [10]byte
		vp8x[0] = 0x10 // Alpha flag ONLY; EXIF/XMP/ICCP/ANIM bits strictly 0.
		wMinus1 := uint32(imgWidth - 1)
		hMinus1 := uint32(imgHeight - 1)
		vp8x[4] = byte(wMinus1)
		vp8x[5] = byte(wMinus1 >> 8)
		vp8x[6] = byte(wMinus1 >> 16)
		vp8x[7] = byte(hMinus1)
		vp8x[8] = byte(hMinus1 >> 8)
		vp8x[9] = byte(hMinus1 >> 16)
		writeRIFFChunk(&body, "VP8X", vp8x[:])
		writeRIFFChunk(&body, "ALPH", alphData)
	}
	writeRIFFChunk(&body, imageTag, imageData)

	var out bytes.Buffer
	out.Grow(8 + body.Len())
	out.WriteString("RIFF")
	var sizeBuf [4]byte
	binary.LittleEndian.PutUint32(sizeBuf[:], uint32(body.Len()))
	out.Write(sizeBuf[:])
	out.Write(body.Bytes())

	return finalizeSanitizedImage(out.Bytes(), "webp", "image/webp", imgWidth, imgHeight)
}

func writeRIFFChunk(dst *bytes.Buffer, fourCC string, payload []byte) {
	dst.WriteString(fourCC)
	var sizeBuf [4]byte
	binary.LittleEndian.PutUint32(sizeBuf[:], uint32(len(payload)))
	dst.Write(sizeBuf[:])
	dst.Write(payload)
	if len(payload)%2 == 1 {
		dst.WriteByte(0x00)
	}
}

// parseVP8KeyframeDimensions validates an RFC 6386 VP8 lossy keyframe header.
func parseVP8KeyframeDimensions(payload []byte) (int, int, error) {
	if len(payload) < 10 {
		return 0, 0, errFeedbackImageInvalid
	}
	frameTag := uint32(payload[0]) | uint32(payload[1])<<8 | uint32(payload[2])<<16
	// Bit 0 == 0 indicates keyframe; non-keyframes are invalid for still WebP.
	if (frameTag & 0x01) != 0 {
		return 0, 0, errFeedbackImageInvalid
	}
	firstPartLen := int(frameTag >> 5)
	if firstPartLen == 0 || 10+firstPartLen > len(payload) {
		return 0, 0, errFeedbackImageInvalid
	}
	// VP8 keyframe start code: 0x9d 0x01 0x2a.
	if payload[3] != 0x9d || payload[4] != 0x01 || payload[5] != 0x2a {
		return 0, 0, errFeedbackImageInvalid
	}
	rawW := binary.LittleEndian.Uint16(payload[6:8])
	rawH := binary.LittleEndian.Uint16(payload[8:10])
	w := int(rawW & 0x3fff)
	h := int(rawH & 0x3fff)
	if !validFeedbackImageDimensions(w, h) {
		return 0, 0, errFeedbackImageDimensions
	}
	return w, h, nil
}

// parseVP8LDimensions validates a WebP lossless (VP8L) bitstream header.
func parseVP8LDimensions(payload []byte) (int, int, error) {
	if len(payload) < 5 {
		return 0, 0, errFeedbackImageInvalid
	}
	if payload[0] != 0x2f {
		return 0, 0, errFeedbackImageInvalid
	}
	bits := binary.LittleEndian.Uint32(payload[1:5])
	// Top 3 bits are version number and must be 0 per RFC 9649.
	if (bits >> 29) != 0 {
		return 0, 0, errFeedbackImageInvalid
	}
	w := int(bits&0x3fff) + 1
	h := int((bits>>14)&0x3fff) + 1
	if !validFeedbackImageDimensions(w, h) {
		return 0, 0, errFeedbackImageDimensions
	}
	return w, h, nil
}

func validateWebPAlphaChunk(payload []byte, w, h int) error {
	if len(payload) < 2 {
		return errFeedbackImageInvalid
	}
	hdr := payload[0]
	// Bits 6-7 reserved and must be 0; bits 0-1 compression (0=raw, 1=VP8L).
	if (hdr & 0xc0) != 0 {
		return errFeedbackImageInvalid
	}
	compression := hdr & 0x03
	data := payload[1:]
	switch compression {
	case 0:
		if int64(len(data)) != int64(w)*int64(h) {
			return errFeedbackImageInvalid
		}
		return nil
	case 1:
		// VP8L-compressed alpha stream omits the 5-byte VP8L header per RFC 9649 §2.7.1.
		if len(data) == 0 {
			return errFeedbackImageInvalid
		}
		return nil
	default:
		return errFeedbackImageInvalid
	}
}

// Ensure image package reference stays explicit for stdlib decoder registration clarity.
var _ image.Config
