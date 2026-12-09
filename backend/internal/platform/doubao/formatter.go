package doubao

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/netip"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

const (
	maxDoubaoItems   = 30
	maxSafeJSInt     = int64(9007199254740991)
	minValidUnixTime = int64(1700000000)
	maxValidUnixTime = int64(2500000000)
	maxExpandDepth   = 18
)

var (
	doubaoMediaSuffixes = []string{
		".byteimg.com",
		".douyinpic.com",
		".douyinvod.com",
		".douyin.com",
		".snssdk.com",
	}
	hex32PathSegmentRE = regexp.MustCompile(`^[0-9a-fA-F]{32}$`)
	hex8PathSegmentRE  = regexp.MustCompile(`^[0-9a-fA-F]{8}$`)
)

// flexInt64 accepts JSON integers, floats, or numeric strings.
type flexInt64 int64

func (f *flexInt64) UnmarshalJSON(data []byte) error {
	s := strings.TrimSpace(string(data))
	if s == "" || s == "null" {
		*f = 0
		return nil
	}
	if strings.HasPrefix(s, `"`) {
		var str string
		if err := json.Unmarshal(data, &str); err == nil {
			str = strings.TrimSpace(str)
			if v, err := strconv.ParseInt(str, 10, 64); err == nil {
				*f = flexInt64(v)
				return nil
			}
			if fv, err := strconv.ParseFloat(str, 64); err == nil && !math.IsNaN(fv) && !math.IsInf(fv, 0) {
				*f = flexInt64(fv)
				return nil
			}
		}
		*f = 0
		return nil
	}
	if v, err := strconv.ParseInt(s, 10, 64); err == nil {
		*f = flexInt64(v)
		return nil
	}
	if fv, err := strconv.ParseFloat(s, 64); err == nil && !math.IsNaN(fv) && !math.IsInf(fv, 0) {
		*f = flexInt64(fv)
		return nil
	}
	*f = 0
	return nil
}

type doubaoAPIEnvelope struct {
	Code    int    `json:"code"`
	Msg     string `json:"msg"`
	Message string `json:"message"`
	Data    *struct {
		ShareInfo       *doubaoShareInfo `json:"share_info"`
		MessageSnapshot json.RawMessage  `json:"message_snapshot"`
	} `json:"data"`
}

type doubaoShareInfo struct {
	ShareID         string    `json:"share_id"`
	ShareName       string    `json:"share_name"`
	ShareStatus     int       `json:"share_status"`
	ShareBizType    int       `json:"share_biz_type"`
	ShareVisibility int       `json:"share_visibility"`
	ShareTime       flexInt64 `json:"share_time"`
	User            *struct {
		NickName string `json:"nick_name"`
	} `json:"user"`
}

type doubaoPlayInfoEnvelope struct {
	Code int `json:"code"`
	Data *struct {
		PlayInfos []doubaoPlayInfo `json:"play_infos"`
	} `json:"data"`
}

type doubaoPlayInfo struct {
	Main       string  `json:"main"`
	Backup     string  `json:"backup"`
	Definition string  `json:"definition"`
	CodecType  string  `json:"codec_type"`
	Format     string  `json:"format"`
	Width      int64   `json:"width"`
	Height     int64   `json:"height"`
	Size       int64   `json:"size"`
	Bitrate    int64   `json:"bitrate"`
	FPS        float64 `json:"fps"`
	Duration   float64 `json:"duration"`
}

type doubaoRefreshEnvelope struct {
	Code int `json:"code"`
	Data *struct {
		FileURLs []struct {
			MainURL string `json:"main_url"`
			BackURL string `json:"back_url"`
		} `json:"file_urls"`
	} `json:"data"`
}

type extractedImage struct {
	key              string
	primaryURL       string
	refreshedMainURL string
	refreshedBackURL string
	width            int64
	height           int64
}

type ssrVideoStream struct {
	key        string
	definition string
	codec      string
	width      int64
	height     int64
	size       int64
	bitrate    int64
	urls       []string
}

type extractedVideo struct {
	vid                string
	durationSec        float64
	urlExpire          int64
	posterURL          string
	refreshedPosterURL string
	ssrStreams         []ssrVideoStream
	playInfos          []doubaoPlayInfo
}

type extractedMedia struct {
	images     []extractedImage
	videos     []extractedVideo
	totalCount int
	truncated  bool
}

func extractCreationsFromSnapshot(snap map[string]any, now int64) extractedMedia {
	_ = now
	result := extractedMedia{}
	seenImages := map[string]bool{}
	seenVideos := map[string]bool{}

	msgs, _ := snap["message_list"].([]any)
	totalCollected := 0

	for _, rawMsg := range msgs {
		msg, ok := rawMsg.(map[string]any)
		if !ok {
			continue
		}
		// Strictly isolate AI creations (user_type == 2) from HUMAN uploaded reference images (user_type == 1).
		if anyToInt64(msg["user_type"]) != 2 {
			continue
		}
		blocks, _ := msg["content_block"].([]any)
		for _, rawBlk := range blocks {
			blk, ok := rawBlk.(map[string]any)
			if !ok {
				continue
			}
			blockType := anyToInt64(blk["block_type"])
			// Ignore thumbnail mirror blocks (10010) and user attachment blocks (10052).
			if blockType == 10010 || blockType == 10052 {
				continue
			}
			content := expandObjectField(blk["content"])
			if content == nil {
				continue
			}
			// Never read user attachment_block even if nested inside an AI message.
			if _, hasAttach := content["attachment_block"]; hasAttach {
				continue
			}

			creations := collectCreationObjects(content)
			for _, creation := range creations {
				// Exclude CreationTypeLocalImage (3) and CreationTypeLocalVideo (4).
				cType := anyToInt64(creation["type"])
				if cType == 3 || cType == 4 {
					continue
				}

				if imgMap, ok := creation["image"].(map[string]any); ok {
					if stVal, hasSt := imgMap["status"]; hasSt && stVal != nil && anyToInt64(stVal) != 2 {
						continue
					}
					rawSpec, _ := imgMap["image_ori_raw"].(map[string]any)
					oriSpec, _ := imgMap["image_ori"].(map[string]any)
					rawURL := sanitizeDoubaoMediaURL(anyToString(mapField(rawSpec, "url")))
					oriURL := sanitizeDoubaoMediaURL(anyToString(mapField(oriSpec, "url")))
					chosenURL := rawURL
					chosenSpec := rawSpec
					if chosenURL == "" {
						chosenURL = oriURL
						chosenSpec = oriSpec
					}
					if chosenURL == "" {
						continue
					}
					key := firstNonEmpty(anyToString(imgMap["key"]), anyToString(creation["id"]), chosenURL)
					if seenImages[key] {
						continue
					}
					seenImages[key] = true
					result.totalCount++
					if totalCollected >= maxDoubaoItems {
						result.truncated = true
						continue
					}
					totalCollected++
					result.images = append(result.images, extractedImage{
						key:        key,
						primaryURL: chosenURL,
						width:      anyToInt64(mapField(chosenSpec, "width")),
						height:     anyToInt64(mapField(chosenSpec, "height")),
					})
				}

				if vidMap, ok := creation["video"].(map[string]any); ok {
					if stVal, hasSt := vidMap["status"]; hasSt && stVal != nil && anyToInt64(stVal) != 3 {
						continue
					}
					vidID := firstNonEmpty(anyToString(vidMap["vid"]), anyToString(creation["id"]))
					if vidID == "" || seenVideos[vidID] {
						continue
					}
					seenVideos[vidID] = true
					result.totalCount++
					if totalCollected >= maxDoubaoItems {
						result.truncated = true
						continue
					}
					totalCollected++

					vm := expandObjectField(vidMap["video_model"])
					ev := extractedVideo{
						vid:         vidID,
						durationSec: anyToFloat64(vidMap["duration"]),
						urlExpire:   anyToInt64(mapField(vm, "url_expire")),
					}
					if pURL := sanitizeDoubaoPosterURL(anyToString(mapField(vm, "poster_url"))); pURL != "" {
						ev.posterURL = pURL
					}
					if vlist, ok := mapField(vm, "video_list").(map[string]any); ok {
						keys := make([]string, 0, len(vlist))
						for k := range vlist {
							keys = append(keys, k)
						}
						sort.Strings(keys)
						for _, k := range keys {
							sv, ok := vlist[k].(map[string]any)
							if !ok {
								continue
							}
							var urls []string
							for _, field := range []string{"main_url", "backup_url_1"} {
								if decoded := decodePossibleBase64URL(anyToString(sv[field])); decoded != "" {
									if clean := sanitizeDoubaoMediaURL(decoded); clean != "" && !containsString(urls, clean) {
										urls = append(urls, clean)
									}
								}
							}
							if len(urls) == 0 {
								continue
							}
							ev.ssrStreams = append(ev.ssrStreams, ssrVideoStream{
								key:        k,
								definition: anyToString(sv["definition"]),
								codec:      anyToString(sv["codec_type"]),
								width:      anyToInt64(sv["vwidth"]),
								height:     anyToInt64(sv["vheight"]),
								size:       anyToInt64(sv["size"]),
								bitrate:    anyToInt64(sv["bitrate"]),
								urls:       urls,
							})
						}
					}
					result.videos = append(result.videos, ev)
				}
			}
		}
	}

	return result
}

func collectCreationObjects(content map[string]any) []map[string]any {
	var out []map[string]any
	appendSlice := func(raw any) {
		arr, _ := raw.([]any)
		for _, el := range arr {
			if m, ok := el.(map[string]any); ok {
				out = append(out, m)
			}
		}
	}
	if _, ok := content["creations"]; ok {
		appendSlice(content["creations"])
	}
	if cb, ok := content["creation_block"].(map[string]any); ok {
		appendSlice(cb["creations"])
	}
	if rm, ok := content["rich_media_layout_block"].(map[string]any); ok {
		if media, ok := rm["media"].([]any); ok {
			for _, rawMed := range media {
				med, ok := rawMed.(map[string]any)
				if !ok {
					continue
				}
				if cr, ok := med["creation"].(map[string]any); ok {
					out = append(out, cr)
				}
			}
		}
	}
	return out
}

func formatDoubaoResult(media extractedMedia, info *doubaoShareInfo, shareID, canonicalURL string, now int64) unified.Object {
	items := unified.Array{}
	itemIdx := 0
	builtVideos := 0

	// Order videos before images so mixed threads default to video while exposing all images in the album group.
	for _, v := range media.videos {
		if item := buildDoubaoVideoItem(v, itemIdx+1, canonicalURL, now); item != nil {
			itemIdx++
			builtVideos++
			items = append(items, item)
		}
	}
	for _, img := range media.images {
		itemIdx++
		items = append(items, buildDoubaoImageItem(img, itemIdx, canonicalURL, now))
	}

	if len(items) == 0 {
		return unified.ContractError("NO_MEDIA", "该豆包分享中的媒体地址已过期或暂不可用，请稍后重试", true)
	}

	title := "豆包分享"
	if info != nil && strings.TrimSpace(info.ShareName) != "" {
		title = truncateRunes(info.ShareName, 120)
	}

	data := unified.Object{
		"platform":        "doubao",
		"content_id":      shareID,
		"source_url":      canonicalURL,
		"refresh_url":     "/api/parse?schema_version=1.0&url=" + unified.RFC3986Query(canonicalURL),
		"title":           title,
		"items":           items,
		"default_item_id": unified.Str(unified.Map(items[0])["id"]),
	}

	if firstCover := unified.Map(unified.Map(items[0])["cover"]); len(firstCover) > 0 {
		data["cover"] = unified.Clone(firstCover)
	}
	if info != nil {
		if info.User != nil && strings.TrimSpace(info.User.NickName) != "" {
			data["author"] = unified.Object{"name": strings.TrimSpace(info.User.NickName)}
		}
		if pub := formatUnixTimestamp(int64(info.ShareTime)); pub != "" {
			data["published_at"] = pub
		}
	}
	if len(items) > 1 {
		itemIDs := make(unified.Array, 0, len(items))
		for _, it := range items {
			itemIDs = append(itemIDs, unified.Str(unified.Map(it)["id"]))
		}
		droppedVideos := len(media.videos) - builtVideos
		totalCount := media.totalCount - droppedVideos
		if totalCount < len(items) {
			totalCount = len(items)
		}
		data["groups"] = unified.Array{
			unified.Object{
				"id":          "album",
				"kind":        "album",
				"item_ids":    itemIDs,
				"total_count": int64(totalCount),
				"complete":    !media.truncated,
			},
		}
	}

	env := unified.FinalizeData(data, now)
	if media.truncated {
		env["warnings"] = unified.Array{
			unified.Object{
				"code":    "ITEMS_TRUNCATED",
				"message": "该豆包分享包含超过 30 个媒体项，已按顺序保留前 30 项",
			},
		}
	}
	return env
}

func buildDoubaoVideoItem(v extractedVideo, index int, sourceURL string, now int64) unified.Object {
	type vidVariant struct {
		urls       []string
		label      string
		width      int64
		height     int64
		sizeBytes  int64
		bitrateBPS int64
		fps        float64
		durationMS int64
		codec      string
		priority   int
	}
	var cands []vidVariant
	seenPrimary := map[string]bool{}
	durMS := safeDurationMS(v.durationSec * 1000)

	var maxGPIArea int64
	// 1) Primary: get_play_info streams (7-day TTL, H.264 universal playback).
	for _, pi := range v.playInfos {
		var urls []string
		if u := sanitizeDoubaoMediaURL(pi.Main); u != "" {
			urls = append(urls, u)
		}
		if u := sanitizeDoubaoMediaURL(pi.Backup); u != "" && !containsString(urls, u) {
			urls = append(urls, u)
		}
		if len(urls) == 0 || seenPrimary[urls[0]] {
			continue
		}
		seenPrimary[urls[0]] = true
		area := safeArea(pi.Width, pi.Height)
		if area > maxGPIArea {
			maxGPIArea = area
		}
		dMS := durMS
		if dMS == 0 && pi.Duration > 0 {
			dMS = safeDurationMS(pi.Duration * 1000)
		}
		prio := 100
		if strings.Contains(strings.ToLower(pi.CodecType), "h264") || strings.Contains(strings.ToLower(pi.CodecType), "avc") {
			prio = 110
		}
		cands = append(cands, vidVariant{
			urls:       urls,
			label:      buildDoubaoVideoLabel(pi.Width, pi.Height, pi.Definition, pi.CodecType),
			width:      pi.Width,
			height:     pi.Height,
			sizeBytes:  pi.Size,
			bitrateBPS: pi.Bitrate,
			fps:        pi.FPS,
			durationMS: dMS,
			codec:      pi.CodecType,
			priority:   prio,
		})
	}

	// 2) Unexpired snapshot streams: always include if get_play_info yielded nothing, OR keep any
	// strictly higher-pixel unexpired stream (e.g. future 1080p+ HEVC) so we never downgrade quality.
	snapshotNotExpired := v.urlExpire == 0 || v.urlExpire > now+expiryMarginSec
	for _, sv := range v.ssrStreams {
		if len(sv.urls) == 0 || seenPrimary[sv.urls[0]] {
			continue
		}
		urlExp := extractByteDanceExpiryUnix(sv.urls[0])
		if !snapshotNotExpired || (urlExp > 0 && urlExp <= now+expiryMarginSec) {
			continue
		}
		area := safeArea(sv.width, sv.height)
		if len(cands) > 0 && area <= maxGPIArea {
			continue
		}
		seenPrimary[sv.urls[0]] = true
		prio := 80
		if area > maxGPIArea && maxGPIArea > 0 {
			prio = 120
		}
		cands = append(cands, vidVariant{
			urls:       sv.urls,
			label:      buildDoubaoVideoLabel(sv.width, sv.height, sv.definition, sv.codec),
			width:      sv.width,
			height:     sv.height,
			sizeBytes:  sv.size,
			bitrateBPS: sv.bitrate,
			durationMS: durMS,
			codec:      sv.codec,
			priority:   prio,
		})
	}

	if len(cands) == 0 {
		return nil
	}

	sort.SliceStable(cands, func(i, j int) bool {
		if cands[i].priority != cands[j].priority {
			return cands[i].priority > cands[j].priority
		}
		ai := safeArea(cands[i].width, cands[i].height)
		aj := safeArea(cands[j].width, cands[j].height)
		if ai != aj {
			return ai > aj
		}
		if cands[i].bitrateBPS != cands[j].bitrateBPS {
			return cands[i].bitrateBPS > cands[j].bitrateBPS
		}
		return cands[i].urls[0] < cands[j].urls[0]
	})

	variants := make(unified.Array, 0, len(cands))
	for candIdx, c := range cands {
		meta := unified.Object{
			"container": "mp4",
			"extension": "mp4",
			"mime_type": "video/mp4",
		}
		hasTechnical := false
		if c.width > 0 {
			meta["width"] = c.width
			hasTechnical = true
		}
		if c.height > 0 {
			meta["height"] = c.height
			hasTechnical = true
		}
		if c.durationMS > 0 {
			meta["duration_ms"] = c.durationMS
			hasTechnical = true
		}
		if c.fps > 0 && !math.IsNaN(c.fps) && !math.IsInf(c.fps, 0) {
			meta["fps"] = c.fps
			hasTechnical = true
		}
		if c.bitrateBPS > 0 {
			meta["bitrate_bps"] = c.bitrateBPS
			hasTechnical = true
		}
		if hasTechnical {
			meta["evidence"] = "upstream"
		}
		sources := make(unified.Array, 0, len(c.urls))
		for idx, rawU := range c.urls {
			src := unified.Object{
				"id":            "s-" + shortHash(rawU),
				"url":           rawU,
				"access":        "direct",
				"browser_fetch": "allowed",
			}
			if idx == 0 && c.sizeBytes > 0 {
				src["size_bytes"] = c.sizeBytes
			}
			if exp := extractByteDanceExpiryRFC3339(rawU); exp != "" {
				src["expires_at"] = exp
			}
			sources = append(sources, src)
		}
		variants = append(variants, unified.Object{
			// Encode deterministic priority rank prefix so unified.FinalizeData's
			// lexical same-resolution tie-breaker preserves H.264/priority ordering
			// instead of falling back to SHA-256 hash lottery.
			"id":       fmt.Sprintf("mp4-%02d-%s", candIdx+1, shortHash(c.urls[0])),
			"label":    c.label,
			"metadata": meta,
			"delivery": unified.Object{
				"kind":    "file",
				"sources": sources,
			},
		})
	}

	itemID := "video-" + strconv.Itoa(index)
	item := unified.Object{
		"id":          itemID,
		"type":        "video",
		"index":       index,
		"default":     nil,
		"variants":    variants,
		"resolve_url": unified.ResolveURL(sourceURL, itemID),
	}
	if durMS > 0 {
		item["duration_ms"] = durMS
	}
	posterURL := firstNonEmpty(v.refreshedPosterURL, v.posterURL)
	if posterURL != "" {
		if exp := extractByteDanceExpiryUnix(posterURL); exp == 0 || exp > now+expiryMarginSec {
			item["cover"] = buildCoverObject(posterURL)
		}
	}
	return item
}

func buildDoubaoImageItem(img extractedImage, index int, sourceURL string, now int64) unified.Object {
	// Order sources so non-p11 refreshed route comes first when p11 cold-node or expired refresh succeeded,
	// retaining unexpired alternate routes as backup for automatic Web client failover.
	var urls []string
	if img.refreshedBackURL != "" && !isColdP11Host(img.refreshedBackURL) {
		urls = append(urls, img.refreshedBackURL)
	}
	if img.refreshedMainURL != "" && !containsString(urls, img.refreshedMainURL) {
		urls = append(urls, img.refreshedMainURL)
	}
	if img.refreshedBackURL != "" && !containsString(urls, img.refreshedBackURL) {
		urls = append(urls, img.refreshedBackURL)
	}
	primaryExpired := false
	if exp := extractByteDanceExpiryUnix(img.primaryURL); exp > 0 && exp <= now+expiryMarginSec {
		primaryExpired = true
	}
	if img.primaryURL != "" && !containsString(urls, img.primaryURL) && (!primaryExpired || len(urls) == 0) {
		urls = append(urls, img.primaryURL)
	}

	primary := urls[0]
	ext, mimeType := inferDoubaoImageExtAndMime(primary)
	meta := unified.Object{
		"extension": ext,
		"mime_type": mimeType,
	}
	if img.width > 0 {
		meta["width"] = img.width
	}
	if img.height > 0 {
		meta["height"] = img.height
	}
	if img.width > 0 || img.height > 0 {
		meta["evidence"] = "upstream"
	}

	sources := make(unified.Array, 0, len(urls))
	for _, u := range urls {
		src := unified.Object{
			"id":            "s-" + shortHash(u),
			"url":           u,
			"access":        "direct",
			"browser_fetch": "allowed",
		}
		if exp := extractByteDanceExpiryRFC3339(u); exp != "" {
			src["expires_at"] = exp
		}
		sources = append(sources, src)
	}

	itemID := "image-" + strconv.Itoa(index)
	variant := unified.Object{
		"id":       "orig-" + shortHash(primary),
		"label":    "原图",
		"metadata": meta,
		"delivery": unified.Object{
			"kind":    "file",
			"sources": sources,
		},
	}
	return unified.Object{
		"id":          itemID,
		"type":        "image",
		"index":       index,
		"default":     nil,
		"cover":       buildCoverObject(primary),
		"variants":    unified.Array{variant},
		"resolve_url": unified.ResolveURL(sourceURL, itemID),
	}
}

func sanitizeDoubaoMediaURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 4096 || strings.ContainsRune(trimmed, '\\') || unified.MediaURL(trimmed) != trimmed {
		return ""
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.User != nil || u.Opaque != "" || strings.HasSuffix(u.Host, ":") || strings.ToLower(u.Scheme) != "https" {
		return ""
	}
	if port := u.Port(); port != "" && port != "443" {
		return ""
	}
	rawHost := strings.ToLower(u.Hostname())
	if strings.HasSuffix(rawHost, "..") {
		return ""
	}
	host := strings.TrimSuffix(rawHost, ".")
	if host == "" || host == "localhost" || host == "doubao.com" || host == "www.doubao.com" {
		return ""
	}
	if _, ipErr := netip.ParseAddr(host); ipErr == nil {
		return ""
	}
	for _, suf := range doubaoMediaSuffixes {
		if strings.HasSuffix(host, suf) && len(host) > len(suf) {
			return trimmed
		}
	}
	return ""
}

func sanitizeDoubaoPosterURL(raw string) string {
	clean := sanitizeDoubaoMediaURL(raw)
	if clean == "" {
		return ""
	}
	if u, err := url.Parse(clean); err == nil {
		if strings.HasSuffix(strings.ToLower(u.Path), ".heic") {
			return ""
		}
	}
	return clean
}

func isColdP11Host(rawURL string) bool {
	u, err := url.Parse(rawURL)
	if err != nil {
		return false
	}
	return strings.HasPrefix(strings.ToLower(u.Hostname()), "p11-")
}

func needsImageRefresh(rawURL string, now int64) bool {
	if rawURL == "" {
		return false
	}
	if isColdP11Host(rawURL) {
		return true
	}
	if exp := extractByteDanceExpiryUnix(rawURL); exp > 0 && exp <= now+expiryMarginSec {
		return true
	}
	return false
}

func pickNonColdURL(mainU, backU string) string {
	if backU != "" && !isColdP11Host(backU) {
		return backU
	}
	if mainU != "" {
		return mainU
	}
	return backU
}

func extractByteDanceExpiryUnix(rawURL string) int64 {
	u, err := url.Parse(rawURL)
	if err != nil {
		return 0
	}
	if rawExp := strings.TrimSpace(u.Query().Get("x-expires")); rawExp != "" {
		if ts, parseErr := strconv.ParseInt(rawExp, 10, 64); parseErr == nil && ts >= minValidUnixTime && ts <= maxValidUnixTime {
			return ts
		}
	}
	segs := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(segs) >= 2 && hex32PathSegmentRE.MatchString(segs[0]) && hex8PathSegmentRE.MatchString(segs[1]) {
		if ts, parseErr := strconv.ParseInt(segs[1], 16, 64); parseErr == nil && ts >= minValidUnixTime && ts <= maxValidUnixTime {
			return ts
		}
	}
	return 0
}

func extractByteDanceExpiryRFC3339(rawURL string) string {
	if ts := extractByteDanceExpiryUnix(rawURL); ts > 0 {
		return time.Unix(ts, 0).UTC().Format(time.RFC3339)
	}
	return ""
}

func buildCoverObject(cleanURL string) unified.Object {
	obj := unified.Object{
		"url":    cleanURL,
		"access": "direct",
	}
	if exp := extractByteDanceExpiryRFC3339(cleanURL); exp != "" {
		obj["expires_at"] = exp
	}
	return obj
}

func inferDoubaoImageExtAndMime(rawURL string) (string, string) {
	u, err := url.Parse(rawURL)
	if err == nil {
		lowerPath := strings.ToLower(u.Path)
		switch {
		case strings.HasSuffix(lowerPath, ".png") || strings.Contains(lowerPath, ":png"):
			return "png", "image/png"
		case strings.HasSuffix(lowerPath, ".jpg") || strings.HasSuffix(lowerPath, ".jpeg"):
			return "jpg", "image/jpeg"
		case strings.HasSuffix(lowerPath, ".webp"):
			return "webp", "image/webp"
		case strings.HasSuffix(lowerPath, ".gif"):
			return "gif", "image/gif"
		case strings.Contains(lowerPath, ".webp"):
			return "webp", "image/webp"
		}
	}
	return "png", "image/png"
}

func buildDoubaoVideoLabel(w, h int64, def, codec string) string {
	base := ""
	if w > 0 && h > 0 {
		shortSide := w
		if h < shortSide {
			shortSide = h
		}
		if shortSide >= 2160 {
			base = "4K"
		} else if shortSide >= 1440 {
			base = "2K"
		} else {
			base = strconv.FormatInt(shortSide, 10) + "p"
		}
	} else if d := strings.TrimSpace(def); d != "" {
		base = d
	} else {
		base = "高清"
	}
	lowCodec := strings.ToLower(strings.TrimSpace(codec))
	if strings.Contains(lowCodec, "bytevc1") || strings.Contains(lowCodec, "hevc") || strings.Contains(lowCodec, "h265") {
		return base + " HEVC"
	}
	return base
}

func decodePossibleBase64URL(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.HasPrefix(s, "https://") || strings.HasPrefix(s, "http://") {
		return s
	}
	if len(s) < 16 {
		return ""
	}
	if pad := (4 - len(s)%4) % 4; pad > 0 {
		s += strings.Repeat("=", pad)
	}
	decoded, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		return ""
	}
	text := strings.TrimSpace(string(decoded))
	if strings.HasPrefix(text, "https://") || strings.HasPrefix(text, "http://") {
		return text
	}
	return ""
}

func expandObjectField(raw any) map[string]any {
	switch v := raw.(type) {
	case map[string]any:
		return v
	case string:
		trimmed := strings.TrimSpace(v)
		if strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}") {
			var obj map[string]any
			if json.Unmarshal([]byte(trimmed), &obj) == nil {
				return obj
			}
		}
	}
	return nil
}

func deepExpandJSON(v any, depth int) any {
	if depth > maxExpandDepth {
		return v
	}
	switch typed := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(typed))
		for k, val := range typed {
			out[k] = deepExpandJSON(val, depth+1)
		}
		return out
	case []any:
		out := make([]any, len(typed))
		for i, val := range typed {
			out[i] = deepExpandJSON(val, depth+1)
		}
		return out
	case string:
		trimmed := strings.TrimSpace(typed)
		if (strings.HasPrefix(trimmed, "{") && strings.HasSuffix(trimmed, "}")) ||
			(strings.HasPrefix(trimmed, "[") && strings.HasSuffix(trimmed, "]")) {
			var decoded any
			if json.Unmarshal([]byte(trimmed), &decoded) == nil {
				return deepExpandJSON(decoded, depth+1)
			}
		}
		return typed
	default:
		return v
	}
}

func findNodesByKey(v any, key string) []any {
	var out []any
	switch typed := v.(type) {
	case map[string]any:
		if val, ok := typed[key]; ok {
			out = append(out, val)
		}
		keys := make([]string, 0, len(typed))
		for k := range typed {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			out = append(out, findNodesByKey(typed[k], key)...)
		}
	case []any:
		for _, el := range typed {
			out = append(out, findNodesByKey(el, key)...)
		}
	}
	return out
}

func mapField(m map[string]any, key string) any {
	if m == nil {
		return nil
	}
	return m[key]
}

func anyToString(v any) string {
	switch t := v.(type) {
	case string:
		return strings.TrimSpace(t)
	case float64:
		if !math.IsNaN(t) && !math.IsInf(t, 0) {
			return strconv.FormatInt(int64(t), 10)
		}
	case json.Number:
		return t.String()
	}
	return ""
}

func anyToInt64(v any) int64 {
	switch t := v.(type) {
	case int:
		return int64(t)
	case int64:
		return t
	case float64:
		if !math.IsNaN(t) && !math.IsInf(t, 0) {
			return int64(t)
		}
	case json.Number:
		if i, err := t.Int64(); err == nil {
			return i
		}
	case string:
		if i, err := strconv.ParseInt(strings.TrimSpace(t), 10, 64); err == nil {
			return i
		}
	}
	return 0
}

func anyToFloat64(v any) float64 {
	switch t := v.(type) {
	case float64:
		if !math.IsNaN(t) && !math.IsInf(t, 0) {
			return t
		}
	case int:
		return float64(t)
	case int64:
		return float64(t)
	case string:
		if f, err := strconv.ParseFloat(strings.TrimSpace(t), 64); err == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
			return f
		}
	}
	return 0
}

func formatUnixTimestamp(ts int64) string {
	if ts <= 0 {
		return ""
	}
	if ts > 1_000_000_000_000 {
		ts = ts / 1000
	}
	if ts < minValidUnixTime || ts > maxValidUnixTime {
		return ""
	}
	return time.Unix(ts, 0).UTC().Format(time.RFC3339)
}

func safeArea(w, h int64) int64 {
	if w <= 0 || h <= 0 {
		return 0
	}
	if w > math.MaxInt64/h {
		return math.MaxInt64
	}
	return w * h
}

func safeDurationMS(raw float64) int64 {
	if math.IsNaN(raw) || math.IsInf(raw, 0) || raw <= 0 {
		return 0
	}
	rounded := math.Round(raw)
	if rounded <= 0 {
		return 0
	}
	if rounded >= float64(maxSafeJSInt) {
		return maxSafeJSInt
	}
	return int64(rounded)
}

func shortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:16]
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func truncateRunes(s string, maxRunes int) string {
	runes := []rune(strings.TrimSpace(s))
	if len(runes) <= maxRunes {
		return string(runes)
	}
	return string(runes[:maxRunes])
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}
