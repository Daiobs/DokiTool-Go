package jimeng

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/netip"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

const (
	maxJimengItems   = 50
	maxSafeJSInt     = int64(9007199254740991)
	minValidUnixTime = int64(1700000000)
	maxValidUnixTime = int64(2500000000)
)

var (
	jimengCNMediaSuffixes = []string{
		".vlabvod.com",
		".byteimg.com",
		".douyinpic.com",
	}
	jimengCNMediaHostPatterns = []*regexp.Regexp{
		regexp.MustCompile(`^v[0-9a-z-]+-dreamina-[a-z0-9-]+\.jianying\.com$`),
		regexp.MustCompile(`^v[0-9a-z-]+-dreamina(?:-[a-z0-9-]+)?\.jimeng\.com$`),
	}
	dreaminaMediaSuffixes = []string{
		".tiktokcdn.com",
		".tiktokcdn-us.com",
		".tiktokcdn-eu.com",
		".ibyteimg.com",
		".vlabvod.com",
		".byteimg.com",
	}
	hex32SegmentPattern = regexp.MustCompile(`^[0-9a-fA-F]{32}$`)
	hex8SegmentPattern  = regexp.MustCompile(`^[0-9a-fA-F]{8}$`)
)

// flexString decodes JSON string or numeric scalar values as string.
type flexString string

func (f *flexString) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		*f = ""
		return nil
	}
	var s string
	if err := json.Unmarshal(data, &s); err == nil {
		*f = flexString(s)
		return nil
	}
	var num json.Number
	if err := json.Unmarshal(data, &num); err == nil {
		*f = flexString(num.String())
		return nil
	}
	*f = ""
	return nil
}

func (f flexString) String() string { return string(f) }

// commDescription decodes either a plain JSON string or Jimeng/Dreamina's
// structured {"prompt":[{"item_type":1,"text":"..."}]} object into plain text.
type commDescription string

func (d *commDescription) UnmarshalJSON(data []byte) error {
	trimmed := strings.TrimSpace(string(data))
	if trimmed == "" || trimmed == "null" {
		*d = ""
		return nil
	}
	var s string
	if err := json.Unmarshal(data, &s); err == nil {
		*d = commDescription(strings.TrimSpace(s))
		return nil
	}
	var obj struct {
		Text   string `json:"text"`
		Prompt []struct {
			Text string `json:"text"`
		} `json:"prompt"`
	}
	if err := json.Unmarshal(data, &obj); err == nil {
		if t := strings.TrimSpace(obj.Text); t != "" {
			*d = commDescription(t)
			return nil
		}
		var parts []string
		for _, item := range obj.Prompt {
			if t := strings.TrimSpace(item.Text); t != "" {
				parts = append(parts, t)
			}
		}
		*d = commDescription(strings.Join(parts, " "))
		return nil
	}
	*d = ""
	return nil
}

func (d commDescription) String() string { return string(d) }

type mwebMgetEnvelope struct {
	Ret    flexString `json:"ret"`
	ErrMsg string     `json:"errmsg"`
	Data   *struct {
		EffectItemList []mwebEffectItem `json:"effect_item_list"`
	} `json:"data"`
}

type mwebEffectItem struct {
	CommonAttr     *mwebCommonAttr     `json:"common_attr"`
	Author         *mwebAuthor         `json:"author"`
	Video          *mwebVideo          `json:"video"`
	Image          *mwebImage          `json:"image"`
	Collection     *mwebCollection     `json:"collection"`
	Statistic      *mwebStatistic      `json:"statistic"`
	ShortVideoData *mwebShortVideoData `json:"short_video_data"`
}

type mwebCommonAttr struct {
	ID          string `json:"id"`
	EffectType  int    `json:"effect_type"`
	Title       string `json:"title"`
	Description string `json:"description"`
	CoverURL    string `json:"cover_url"`
	CreateTime  int64  `json:"create_time"`
	Status      int    `json:"status"`
}

type mwebAuthor struct {
	UID       string `json:"uid"`
	Name      string `json:"name"`
	AvatarURL string `json:"avatar_url"`
}

type mwebVideo struct {
	Duration        float64                       `json:"duration"`
	DurationMS      int64                         `json:"duration_ms"`
	CoverURL        string                        `json:"cover_url"`
	HasAudio        *bool                         `json:"has_audio"`
	OriginVideo     *mwebVideoRendition           `json:"origin_video"`
	TranscodedVideo map[string]mwebVideoRendition `json:"transcoded_video"`
}

type mwebVideoRendition struct {
	VideoURL   string  `json:"video_url"`
	CoverURL   string  `json:"cover_url"`
	Width      int64   `json:"width"`
	Height     int64   `json:"height"`
	FPS        float64 `json:"fps"`
	Duration   float64 `json:"duration"`
	Format     string  `json:"format"`
	Definition string  `json:"definition"`
	LogoType   string  `json:"logo_type"`
	Size       int64   `json:"size"`
	Bitrate    int64   `json:"bitrate"`
}

type mwebImage struct {
	LargeImages []mwebImageSpec `json:"large_images"`
}

type mwebImageSpec struct {
	ImageURL string `json:"image_url"`
	Width    int64  `json:"width"`
	Height   int64  `json:"height"`
	Format   string `json:"format"`
	// Upstream `size` on mweb large_images can disagree with served PNG bytes;
	// omit size_bytes intentionally to avoid client progress/integrity mismatch.
}

type mwebCollection struct {
	ItemList []mwebEffectItem `json:"item_list"`
}

type mwebStatistic struct {
	PlayNum     int64 `json:"play_num"`
	FavoriteNum int64 `json:"favorite_num"`
	UsageNum    int64 `json:"usage_num"`
}

type mwebShortVideoData struct {
	Downloadable *bool `json:"downloadable"`
}

type commMgetEnvelope struct {
	Ret    flexString `json:"ret"`
	ErrMsg string     `json:"errmsg"`
	Data   *struct {
		CreativeList []commCreativeEntry `json:"creative_list"`
	} `json:"data"`
}

type commCreativeEntry struct {
	MediaType int             `json:"media_type"`
	Creation  *commCreation   `json:"creation"`
	Image     *commImageEntry `json:"image"`
}

type commPublishedFacts struct {
	IsPrivate   bool `json:"is_private"`
	RawItemType int  `json:"raw_item_type"`
}

type commCreatorInfo struct {
	UID       string `json:"uid"`
	Nickname  string `json:"nickname"`
	Name      string `json:"name"`
	AvatarURL string `json:"avatar_url"`
	Creator   *struct {
		UserID     string `json:"user_id"`
		UserName   string `json:"user_name"`
		UserAvatar string `json:"user_avatar"`
	} `json:"creator"`
}

func (ci *commCreatorInfo) resolved() (uid, name, avatar string) {
	if ci == nil {
		return "", "", ""
	}
	uid = strings.TrimSpace(ci.UID)
	name = firstNonEmpty(ci.Nickname, ci.Name)
	avatar = strings.TrimSpace(ci.AvatarURL)
	if ci.Creator != nil {
		if uid == "" {
			uid = strings.TrimSpace(ci.Creator.UserID)
		}
		if name == "" {
			name = strings.TrimSpace(ci.Creator.UserName)
		}
		if avatar == "" {
			avatar = strings.TrimSpace(ci.Creator.UserAvatar)
		}
	}
	return uid, name, avatar
}

type commCreation struct {
	Description    commDescription     `json:"description"`
	CreatorInfo    *commCreatorInfo    `json:"creator_info"`
	PublishedFacts *commPublishedFacts `json:"published_facts"`
	Metadata       *commCreationMeta   `json:"metadata"`
}

type commCreationMeta struct {
	VideoID     string         `json:"video_id"`
	Title       string         `json:"title"`
	CoverURL    string         `json:"cover_url"`
	VideoURL    string         `json:"video_url"`
	Width       int64          `json:"width"`
	Height      int64          `json:"height"`
	DurationMS  int64          `json:"duration_ms"`
	FPS         float64        `json:"fps"`
	CreatedAt   int64          `json:"created_at"`
	VideoInfo   *commVideoInfo `json:"video_info"`
	SharingInfo *struct {
		ShareTitle string `json:"share_title"`
	} `json:"sharing_info"`
}

type commVideoInfo struct {
	CoverURL        string                   `json:"cover_url"`
	PlayURL         string                   `json:"play_url"`
	VideoDurationMS int64                    `json:"video_duration_ms"`
	Size            int64                    `json:"size"`
	VideoMetas      map[string]commVideoMeta `json:"video_metas"`
}

type commVideoMeta struct {
	URL        string  `json:"url"`
	Definition string  `json:"definition"`
	Width      int64   `json:"width"`
	Height     int64   `json:"height"`
	DurationMS int64   `json:"duration_ms"`
	FPS        float64 `json:"fps"`
	Size       int64   `json:"size"`
	Bitrate    int64   `json:"bitrate"`
}

type commImageEntry struct {
	Description    commDescription     `json:"description"`
	CreatorInfo    *commCreatorInfo    `json:"creator_info"`
	PublishedFacts *commPublishedFacts `json:"published_facts"`
	Metadata       *struct {
		ItemID    string `json:"item_id"`
		Title     string `json:"title"`
		CoverURL  string `json:"cover_url"`
		CreatedAt int64  `json:"created_at"`
	} `json:"metadata"`
	Items []struct {
		Resource *struct {
			URL       string `json:"url"`
			ImageURL  string `json:"image_url"`
			OriginURL string `json:"origin_url"`
			Width     int64  `json:"width"`
			Height    int64  `json:"height"`
			Format    string `json:"format"`
		} `json:"resource"`
	} `json:"items"`
}

// Overseas Dreamina SSR structures (__MODERN_ROUTER_DATA__).
type dreaminaRouterData struct {
	LoaderData map[string]struct {
		PageData *struct {
			ShareLandingPage *dreaminaShareLanding `json:"shareLandingPage"`
		} `json:"pageData"`
	} `json:"loaderData"`
}

type dreaminaShareLanding struct {
	ErrNo   int    `json:"err_no"`
	ErrTips string `json:"err_tips"`
	Data    *struct {
		PageType int `json:"page_type"`
		PageInfo *struct {
			Creation *struct {
				Description commDescription  `json:"description"`
				CreatorInfo *commCreatorInfo `json:"creator_info"`
				Metadata    *struct {
					VideoID      string `json:"video_id"`
					VideoURL     string `json:"video_url"`
					CoverURL     string `json:"cover_url"`
					CreatedAt    int64  `json:"created_at"`
					DurationMS   int64  `json:"duration_ms"`
					Width        int64  `json:"width"`
					Height       int64  `json:"height"`
					DownloadInfo *struct {
						URL                string `json:"url"`
						Format             string `json:"format"`
						WatermarkEndingURL string `json:"watermark_ending_url"`
					} `json:"download_info"`
				} `json:"metadata"`
			} `json:"creation"`
			OgCard *struct {
				Title       string `json:"title"`
				Description string `json:"description"`
			} `json:"og_card"`
		} `json:"page_info"`
	} `json:"data"`
}

func extractDreaminaLanding(rd *dreaminaRouterData) *dreaminaShareLanding {
	if rd == nil || len(rd.LoaderData) == 0 {
		return nil
	}
	keys := make([]string, 0, len(rd.LoaderData))
	for k := range rd.LoaderData {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		entry := rd.LoaderData[k]
		if entry.PageData != nil && entry.PageData.ShareLandingPage != nil {
			return entry.PageData.ShareLandingPage
		}
	}
	return nil
}

func findCommEntry(entries []commCreativeEntry, itemID string) *commCreativeEntry {
	for i := range entries {
		e := &entries[i]
		if e.Creation != nil && e.Creation.Metadata != nil && strings.TrimSpace(e.Creation.Metadata.VideoID) == itemID {
			return e
		}
		if e.Image != nil && e.Image.Metadata != nil && strings.TrimSpace(e.Image.Metadata.ItemID) == itemID {
			return e
		}
	}
	if len(entries) > 0 {
		return &entries[0]
	}
	return nil
}

func sanitizeJimengMediaURL(raw string) string {
	return sanitizeMediaURLWithPolicy(raw, jimengCNMediaSuffixes, jimengCNMediaHostPatterns)
}

func sanitizeDreaminaMediaURL(raw string) string {
	return sanitizeMediaURLWithPolicy(raw, dreaminaMediaSuffixes, nil)
}

func sanitizeMediaURLWithPolicy(raw string, suffixes []string, patterns []*regexp.Regexp) string {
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
	if host == "" || host == "localhost" || host == "jimeng.jianying.com" || host == "jianying.com" || host == "jimeng.com" || host == "dreamina.capcut.com" {
		return ""
	}
	if _, ipErr := netip.ParseAddr(host); ipErr == nil {
		return ""
	}
	for _, suf := range suffixes {
		if strings.HasSuffix(host, suf) && len(host) > len(suf) {
			return trimmed
		}
	}
	for _, pat := range patterns {
		if pat.MatchString(host) {
			return trimmed
		}
	}
	return ""
}

func firstValidJimengMediaURL(candidates ...string) string {
	for _, raw := range candidates {
		if clean := sanitizeJimengMediaURL(raw); clean != "" {
			return clean
		}
	}
	return ""
}

func extractByteDanceExpiryRFC3339(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	if rawExp := strings.TrimSpace(u.Query().Get("x-expires")); rawExp != "" {
		if ts, parseErr := strconv.ParseInt(rawExp, 10, 64); parseErr == nil && ts >= minValidUnixTime && ts <= maxValidUnixTime {
			return time.Unix(ts, 0).UTC().Format(time.RFC3339)
		}
	}
	segs := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(segs) >= 2 && hex32SegmentPattern.MatchString(segs[0]) && hex8SegmentPattern.MatchString(segs[1]) {
		if ts, parseErr := strconv.ParseInt(segs[1], 16, 64); parseErr == nil && ts >= minValidUnixTime && ts <= maxValidUnixTime {
			return time.Unix(ts, 0).UTC().Format(time.RFC3339)
		}
	}
	return ""
}

func mwebItemHasUsableMedia(it *mwebEffectItem) bool {
	if it == nil {
		return false
	}
	if it.Collection != nil && len(it.Collection.ItemList) > 0 {
		for i := range it.Collection.ItemList {
			if _, ok := pickBestMwebImage(it.Collection.ItemList[i].Image); ok {
				return true
			}
		}
	}
	if _, ok := pickBestMwebImage(it.Image); ok {
		return true
	}
	if it.Video != nil {
		if it.Video.OriginVideo != nil && sanitizeJimengMediaURL(it.Video.OriginVideo.VideoURL) != "" {
			return true
		}
		for _, r := range it.Video.TranscodedVideo {
			if sanitizeJimengMediaURL(r.VideoURL) != "" {
				return true
			}
		}
	}
	return false
}

func pickBestMwebImage(img *mwebImage) (mwebImageSpec, bool) {
	if img == nil || len(img.LargeImages) == 0 {
		return mwebImageSpec{}, false
	}
	var best mwebImageSpec
	bestArea := int64(-1)
	found := false
	for _, spec := range img.LargeImages {
		clean := sanitizeJimengMediaURL(spec.ImageURL)
		if clean == "" {
			continue
		}
		area := safeArea(spec.Width, spec.Height)
		if !found || area > bestArea {
			spec.ImageURL = clean
			best = spec
			bestArea = area
			found = true
		}
	}
	return best, found
}

type videoCandidate struct {
	key         string
	label       string
	urls        []string
	width       int64
	height      int64
	fps         float64
	durationMS  int64
	sizeBytes   int64
	bitrateBPS  int64
	hasAudio    *bool
	watermarked bool
	priority    int // higher is preferred
}

func isWatermarkedLogoType(logoType string) bool {
	return strings.TrimSpace(logoType) != ""
}

func isWatermarkedMetaKey(key string) bool {
	low := strings.ToLower(strings.TrimSpace(key))
	return strings.Contains(low, "watermark") || strings.Contains(low, "ending")
}

func collectJimengVideoCandidates(et int, mwebItem *mwebEffectItem, commEntry *commCreativeEntry) []videoCandidate {
	var out []videoCandidate
	seenURL := map[string]bool{}

	defaultDurMS := int64(0)
	var workHasAudio *bool
	if mwebItem != nil && mwebItem.Video != nil {
		workHasAudio = mwebItem.Video.HasAudio
		if mwebItem.Video.DurationMS > 0 {
			defaultDurMS = mwebItem.Video.DurationMS
		} else if mwebItem.Video.Duration > 0 {
			defaultDurMS = safeDurationMS(mwebItem.Video.Duration * 1000)
		}
	}
	if defaultDurMS == 0 && commEntry != nil && commEntry.Creation != nil && commEntry.Creation.Metadata != nil {
		if commEntry.Creation.Metadata.DurationMS > 0 {
			defaultDurMS = commEntry.Creation.Metadata.DurationMS
		} else if commEntry.Creation.Metadata.VideoInfo != nil && commEntry.Creation.Metadata.VideoInfo.VideoDurationMS > 0 {
			defaultDurMS = commEntry.Creation.Metadata.VideoInfo.VideoDurationMS
		}
	}

	addCandidate := func(c videoCandidate) {
		var cleanURLs []string
		for _, u := range c.urls {
			clean := sanitizeJimengMediaURL(u)
			if clean != "" && !seenURL[clean] {
				seenURL[clean] = true
				cleanURLs = append(cleanURLs, clean)
			}
		}
		if len(cleanURLs) == 0 {
			return
		}
		c.urls = cleanURLs
		if c.durationMS == 0 {
			c.durationMS = defaultDurMS
		}
		out = append(out, c)
	}

	var commOriginURL string
	var commOriginMeta commVideoMeta
	if commEntry != nil && commEntry.Creation != nil && commEntry.Creation.Metadata != nil && commEntry.Creation.Metadata.VideoInfo != nil {
		if om, ok := commEntry.Creation.Metadata.VideoInfo.VideoMetas["origin"]; ok {
			if clean := sanitizeJimengMediaURL(om.URL); clean != "" {
				commOriginURL = clean
				commOriginMeta = om
			}
		}
	}

	if mwebItem != nil && mwebItem.Video != nil {
		mv := mwebItem.Video
		// 1) For 210: origin_video is the true 2K/3.5K/1080p60 lossless original.
		if mv.OriginVideo != nil {
			ov := mv.OriginVideo
			prio := 80
			if et == 210 {
				prio = 100
			} else if et == 8011 {
				// On 8011, transcoded_video.origin is 60fps while origin_video can be 24fps.
				prio = 75
			}
			wm := isWatermarkedLogoType(ov.LogoType)
			if wm {
				prio -= 40
			}
			addCandidate(videoCandidate{
				key:         "origin",
				label:       buildVideoLabel(ov.Width, ov.Height, ov.Definition, true),
				urls:        []string{ov.VideoURL},
				width:       ov.Width,
				height:      ov.Height,
				fps:         ov.FPS,
				durationMS:  safeDurationMS(ov.Duration * 1000),
				sizeBytes:   ov.Size,
				bitrateBPS:  ov.Bitrate,
				hasAudio:    workHasAudio,
				watermarked: wm,
				priority:    prio,
			})
		}

		// 2) transcoded_video entries (sorted deterministically).
		tvKeys := make([]string, 0, len(mv.TranscodedVideo))
		for k := range mv.TranscodedVideo {
			tvKeys = append(tvKeys, k)
		}
		sort.Strings(tvKeys)
		for _, k := range tvKeys {
			r := mv.TranscodedVideo[k]
			cleanPrimary := sanitizeJimengMediaURL(r.VideoURL)
			if cleanPrimary == "" {
				// Never borrow commOriginURL under an empty/invalid mweb stub, which
				// would drop commOriginMeta's real dimensions, fps, and size.
				continue
			}
			wm := isWatermarkedLogoType(r.LogoType) || isWatermarkedMetaKey(k)
			isOriginKey := strings.EqualFold(k, "origin") || strings.EqualFold(r.Definition, "origin")
			prio := 60
			if isOriginKey {
				if et == 8011 || et == 53 {
					prio = 100
				} else {
					prio = 90
				}
			}
			if wm {
				prio -= 40
			}
			urls := []string{cleanPrimary}
			// On 8011, attach comm origin as backup CDN route for the identical origin file.
			if isOriginKey && !wm && et == 8011 && commOriginURL != "" {
				urls = append(urls, commOriginURL)
			}
			addCandidate(videoCandidate{
				key:         k,
				label:       buildVideoLabel(r.Width, r.Height, firstNonEmpty(r.Definition, k), isOriginKey),
				urls:        urls,
				width:       r.Width,
				height:      r.Height,
				fps:         r.FPS,
				durationMS:  safeDurationMS(r.Duration * 1000),
				sizeBytes:   r.Size,
				bitrateBPS:  r.Bitrate,
				hasAudio:    workHasAudio,
				watermarked: wm,
				priority:    prio,
			})
		}
	}

	// 3) Complementary community/v1/mget_item_info video_metas (critical for 53_comm_only & fallbacks).
	if commEntry != nil && commEntry.Creation != nil && commEntry.Creation.Metadata != nil {
		cm := commEntry.Creation.Metadata
		if cm.VideoInfo != nil && len(cm.VideoInfo.VideoMetas) > 0 {
			vmKeys := make([]string, 0, len(cm.VideoInfo.VideoMetas))
			for k := range cm.VideoInfo.VideoMetas {
				vmKeys = append(vmKeys, k)
			}
			sort.Strings(vmKeys)
			for _, k := range vmKeys {
				vm := cm.VideoInfo.VideoMetas[k]
				wm := isWatermarkedMetaKey(k)
				isOriginKey := strings.EqualFold(k, "origin") || strings.EqualFold(vm.Definition, "origin")
				prio := 50
				if isOriginKey {
					prio = 85
				}
				if wm {
					prio -= 40
				}
				addCandidate(videoCandidate{
					key:         "comm-" + k,
					label:       buildVideoLabel(vm.Width, vm.Height, firstNonEmpty(vm.Definition, k), isOriginKey),
					urls:        []string{vm.URL},
					width:       vm.Width,
					height:      vm.Height,
					fps:         vm.FPS,
					durationMS:  vm.DurationMS,
					sizeBytes:   vm.Size,
					bitrateBPS:  vm.Bitrate,
					hasAudio:    workHasAudio,
					watermarked: wm,
					priority:    prio,
				})
			}
		} else if commOriginURL != "" {
			addCandidate(videoCandidate{
				key:        "comm-origin",
				label:      buildVideoLabel(commOriginMeta.Width, commOriginMeta.Height, "origin", true),
				urls:       []string{commOriginURL},
				width:      commOriginMeta.Width,
				height:     commOriginMeta.Height,
				fps:        commOriginMeta.FPS,
				durationMS: commOriginMeta.DurationMS,
				sizeBytes:  commOriginMeta.Size,
				bitrateBPS: commOriginMeta.Bitrate,
				hasAudio:   workHasAudio,
				priority:   85,
			})
		}
		if len(out) == 0 && cm.VideoInfo != nil && cm.VideoInfo.PlayURL != "" {
			addCandidate(videoCandidate{
				key:        "comm-play",
				label:      buildVideoLabel(cm.Width, cm.Height, "", false),
				urls:       []string{cm.VideoInfo.PlayURL},
				width:      cm.Width,
				height:     cm.Height,
				fps:        cm.FPS,
				durationMS: cm.VideoInfo.VideoDurationMS,
				sizeBytes:  cm.VideoInfo.Size,
				hasAudio:   workHasAudio,
				priority:   35,
			})
		}
		if len(out) == 0 && cm.VideoURL != "" {
			addCandidate(videoCandidate{
				key:        "comm-default",
				label:      buildVideoLabel(cm.Width, cm.Height, "", false),
				urls:       []string{cm.VideoURL},
				width:      cm.Width,
				height:     cm.Height,
				fps:        cm.FPS,
				durationMS: cm.DurationMS,
				hasAudio:   workHasAudio,
				priority:   30,
			})
		}
	}

	// If any clean (non-watermarked) candidate exists, filter out lower-quality watermarked transcodes
	// so users always get native watermark-free quality per Owner ruling.
	hasClean := false
	for _, c := range out {
		if !c.watermarked {
			hasClean = true
			break
		}
	}
	if hasClean {
		filtered := out[:0]
		for _, c := range out {
			if !c.watermarked {
				filtered = append(filtered, c)
			}
		}
		out = filtered
	}

	sort.SliceStable(out, func(i, j int) bool {
		if out[i].priority != out[j].priority {
			return out[i].priority > out[j].priority
		}
		ai := safeArea(out[i].width, out[i].height)
		aj := safeArea(out[j].width, out[j].height)
		if ai != aj {
			return ai > aj
		}
		if out[i].fps != out[j].fps {
			return out[i].fps > out[j].fps
		}
		if out[i].sizeBytes != out[j].sizeBytes {
			return out[i].sizeBytes > out[j].sizeBytes
		}
		return out[i].urls[0] < out[j].urls[0]
	})
	return out
}

func formatJimengCN(mwebItem *mwebEffectItem, commEntry *commCreativeEntry, itemID, sourceURL string, now int64) unified.Object {
	et := 0
	if mwebItem != nil && mwebItem.CommonAttr != nil && mwebItem.CommonAttr.EffectType != 0 {
		et = mwebItem.CommonAttr.EffectType
	} else if commEntry != nil {
		if commEntry.Creation != nil && commEntry.Creation.PublishedFacts != nil {
			et = commEntry.Creation.PublishedFacts.RawItemType
		} else if commEntry.Image != nil && commEntry.Image.PublishedFacts != nil {
			et = commEntry.Image.PublishedFacts.RawItemType
		}
	}

	title := extractJimengTitle(mwebItem, commEntry)
	desc := extractJimengDescription(mwebItem, commEntry)
	rootCover := extractJimengCover(mwebItem, commEntry)

	items := unified.Array{}
	totalGroupCount := 0
	itemsTruncated := false
	isCollection := et == 109 || (mwebItem != nil && mwebItem.Collection != nil && len(mwebItem.Collection.ItemList) > 0)
	isImageWork := et == 9 || isCollection || (commEntry != nil && commEntry.Image != nil && (mwebItem == nil || mwebItem.Video == nil))

	if isImageWork {
		items, totalGroupCount, itemsTruncated = buildJimengImageItems(mwebItem, commEntry, sourceURL)
	}
	if len(items) == 0 {
		vCands := collectJimengVideoCandidates(et, mwebItem, commEntry)
		if len(vCands) > 0 {
			items = append(items, buildVideoItem(vCands, rootCover, 1, sourceURL))
			totalGroupCount = len(items)
			itemsTruncated = false
		}
	}
	if len(items) == 0 {
		return unified.ContractError("NO_MEDIA", "该即梦作品未提供可下载的视频或图片", false)
	}

	if rootCover == nil {
		if firstCover := unified.Map(unified.Map(items[0])["cover"]); len(firstCover) > 0 {
			rootCover = unified.Clone(firstCover)
		}
	}

	data := unified.Object{
		"platform":        "jimeng",
		"content_id":      itemID,
		"source_url":      sourceURL,
		"refresh_url":     "/api/parse?schema_version=1.0&url=" + unified.RFC3986Query(sourceURL),
		"title":           title,
		"items":           items,
		"default_item_id": unified.Str(unified.Map(items[0])["id"]),
	}
	if desc != "" && desc != title {
		data["description"] = desc
	}
	if author := buildJimengAuthor(mwebItem, commEntry); author != nil {
		data["author"] = author
	}
	if rootCover != nil {
		data["cover"] = rootCover
	}
	if pub := extractJimengPublishedAt(mwebItem, commEntry); pub != "" {
		data["published_at"] = pub
	}
	if stats := buildJimengStats(mwebItem); len(stats) > 0 {
		data["statistics"] = stats
	}
	if len(items) > 1 {
		itemIDs := make(unified.Array, 0, len(items))
		for _, it := range items {
			itemIDs = append(itemIDs, unified.Str(unified.Map(it)["id"]))
		}
		if totalGroupCount < len(items) {
			totalGroupCount = len(items)
		}
		data["groups"] = unified.Array{
			unified.Object{
				"id":          "album",
				"kind":        "album",
				"item_ids":    itemIDs,
				"total_count": int64(totalGroupCount),
				"complete":    !itemsTruncated,
			},
		}
	}

	env := unified.FinalizeData(data, now)
	if itemsTruncated {
		env["warnings"] = unified.Array{
			unified.Object{
				"code":    "ITEMS_TRUNCATED",
				"message": "该即梦图集包含超过 50 张图片，已按顺序保留前 50 张",
			},
		}
	}
	return env
}

func buildJimengImageItems(mwebItem *mwebEffectItem, commEntry *commCreativeEntry, sourceURL string) (unified.Array, int, bool) {
	items := unified.Array{}
	seenURL := map[string]bool{}
	totalCount := 0
	truncated := false
	appendSpec := func(rawURL string, w, h int64, formatHint string) {
		clean := sanitizeJimengMediaURL(rawURL)
		if clean == "" || seenURL[clean] {
			return
		}
		seenURL[clean] = true
		totalCount++
		if len(items) >= maxJimengItems {
			truncated = true
			return
		}
		items = append(items, buildImageItem(clean, w, h, formatHint, len(items)+1, sourceURL))
	}

	// 1) Multi-image EffectCollection (109): prefer mweb lossless PNG per sub-item.
	if mwebItem != nil && mwebItem.Collection != nil && len(mwebItem.Collection.ItemList) > 0 {
		for i := range mwebItem.Collection.ItemList {
			if best, ok := pickBestMwebImage(mwebItem.Collection.ItemList[i].Image); ok {
				appendSpec(best.ImageURL, best.Width, best.Height, best.Format)
			}
		}
	}
	// 2) Single image (9): prefer mweb large_images highest resolution lossless PNG.
	if len(items) == 0 && mwebItem != nil && mwebItem.Image != nil {
		if best, ok := pickBestMwebImage(mwebItem.Image); ok {
			appendSpec(best.ImageURL, best.Width, best.Height, best.Format)
		}
	}
	// 3) Fallback to comm image.items[] only when mweb images are absent.
	if len(items) == 0 && commEntry != nil && commEntry.Image != nil {
		for _, sub := range commEntry.Image.Items {
			if sub.Resource == nil {
				continue
			}
			u := firstValidJimengMediaURL(sub.Resource.OriginURL, sub.Resource.ImageURL, sub.Resource.URL)
			if u == "" {
				continue
			}
			appendSpec(u, sub.Resource.Width, sub.Resource.Height, sub.Resource.Format)
		}
	}
	return items, totalCount, truncated
}

func formatDreaminaLanding(landing *dreaminaShareLanding, itemID, sourceURL string, now int64) unified.Object {
	if landing == nil || landing.Data == nil || landing.Data.PageInfo == nil || landing.Data.PageInfo.Creation == nil || landing.Data.PageInfo.Creation.Metadata == nil {
		return unified.ContractError("NO_MEDIA", "该 Dreamina 分享页未提供可下载媒体", false)
	}
	cr := landing.Data.PageInfo.Creation
	meta := cr.Metadata

	var urls []string
	for _, raw := range []string{meta.VideoURL} {
		if clean := sanitizeDreaminaMediaURL(raw); clean != "" {
			urls = append(urls, clean)
		}
	}
	if meta.DownloadInfo != nil {
		if clean := sanitizeDreaminaMediaURL(meta.DownloadInfo.URL); clean != "" && !containsString(urls, clean) {
			urls = append(urls, clean)
		}
		if len(urls) == 0 {
			if clean := sanitizeDreaminaMediaURL(meta.DownloadInfo.WatermarkEndingURL); clean != "" {
				urls = append(urls, clean)
			}
		}
	}
	if len(urls) == 0 {
		return unified.ContractError("NO_MEDIA", "该 Dreamina 作品未提供可用视频流", false)
	}

	var cover unified.Object
	if cleanCov := sanitizeDreaminaMediaURL(meta.CoverURL); cleanCov != "" {
		cover = buildCoverObject(cleanCov)
	}

	cand := videoCandidate{
		key:        "origin",
		label:      buildVideoLabel(meta.Width, meta.Height, "origin", true),
		urls:       urls,
		width:      meta.Width,
		height:     meta.Height,
		durationMS: meta.DurationMS,
	}
	items := unified.Array{buildVideoItem([]videoCandidate{cand}, cover, 1, sourceURL)}

	ogTitle := ""
	if landing.Data.PageInfo.OgCard != nil {
		ogTitle = landing.Data.PageInfo.OgCard.Title
	}
	title := firstNonEmpty(ogTitle, cr.Description.String(), "Dreamina Work")
	displayTitle := truncateRunes(title, 120)
	contentID := firstNonEmpty(meta.VideoID, itemID)

	data := unified.Object{
		"platform":        "jimeng",
		"content_id":      contentID,
		"source_url":      sourceURL,
		"refresh_url":     "/api/parse?schema_version=1.0&url=" + unified.RFC3986Query(sourceURL),
		"title":           displayTitle,
		"items":           items,
		"default_item_id": unified.Str(unified.Map(items[0])["id"]),
	}
	if desc := strings.TrimSpace(cr.Description.String()); desc != "" && desc != displayTitle {
		data["description"] = desc
	}
	if cover != nil {
		data["cover"] = cover
	}
	if cr.CreatorInfo != nil {
		uid, name, rawAvatar := cr.CreatorInfo.resolved()
		author := unified.Object{}
		if uid != "" {
			author["id"] = uid
		}
		if name != "" {
			author["name"] = name
		}
		if av := sanitizeDreaminaMediaURL(rawAvatar); av != "" {
			author["avatar"] = buildCoverObject(av)
		}
		if len(author) > 0 {
			data["author"] = author
		}
	}
	if pub := formatUnixTimestamp(meta.CreatedAt); pub != "" {
		data["published_at"] = pub
	}
	return unified.FinalizeData(data, now)
}

func buildVideoItem(cands []videoCandidate, cover unified.Object, index int, sourceURL string) unified.Object {
	variants := make(unified.Array, 0, len(cands))
	var durMS int64
	for candIdx, c := range cands {
		if durMS == 0 && c.durationMS > 0 {
			durMS = c.durationMS
		}
		meta := unified.Object{
			"container": "mp4",
			"extension": "mp4",
			"mime_type": "video/mp4",
		}
		hasTechnical := false
		if c.hasAudio != nil {
			meta["has_audio"] = *c.hasAudio
			hasTechnical = true
		}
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
		for idx, rawURL := range c.urls {
			src := unified.Object{
				"id":            "s-" + shortHash(rawURL),
				"url":           rawURL,
				"access":        "direct",
				"browser_fetch": "allowed",
			}
			if idx == 0 && c.sizeBytes > 0 {
				src["size_bytes"] = c.sizeBytes
			}
			if exp := extractByteDanceExpiryRFC3339(rawURL); exp != "" {
				src["expires_at"] = exp
			}
			sources = append(sources, src)
		}
		variants = append(variants, unified.Object{
			// Encode deterministic priority rank prefix so unified.FinalizeData's
			// lexical same-resolution tie-breaker preserves parser preference order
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
	if cover != nil {
		item["cover"] = unified.CloneValue(cover)
	}
	if durMS > 0 {
		item["duration_ms"] = durMS
	}
	return item
}

func buildImageItem(imageURL string, w, h int64, formatHint string, index int, sourceURL string) unified.Object {
	ext, mimeType := inferImageExtAndMime(imageURL, formatHint)
	meta := unified.Object{
		"extension": ext,
		"mime_type": mimeType,
	}
	if w > 0 {
		meta["width"] = w
	}
	if h > 0 {
		meta["height"] = h
	}
	if w > 0 || h > 0 {
		meta["evidence"] = "upstream"
	}
	src := unified.Object{
		"id":            "s-" + shortHash(imageURL),
		"url":           imageURL,
		"access":        "direct",
		"browser_fetch": "allowed",
	}
	if exp := extractByteDanceExpiryRFC3339(imageURL); exp != "" {
		src["expires_at"] = exp
	}
	itemID := "image-" + strconv.Itoa(index)
	variant := unified.Object{
		"id":       "orig-" + shortHash(imageURL),
		"label":    "原图",
		"metadata": meta,
		"delivery": unified.Object{
			"kind":    "file",
			"sources": unified.Array{src},
		},
	}
	return unified.Object{
		"id":          itemID,
		"type":        "image",
		"index":       index,
		"default":     nil,
		"cover":       buildCoverObject(imageURL),
		"variants":    unified.Array{variant},
		"resolve_url": unified.ResolveURL(sourceURL, itemID),
	}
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

func extractJimengTitle(mwebItem *mwebEffectItem, commEntry *commCreativeEntry) string {
	var candidates []string
	if mwebItem != nil && mwebItem.CommonAttr != nil {
		candidates = append(candidates, mwebItem.CommonAttr.Title, mwebItem.CommonAttr.Description)
	}
	if commEntry != nil {
		if commEntry.Creation != nil {
			if commEntry.Creation.Metadata != nil {
				if commEntry.Creation.Metadata.SharingInfo != nil {
					candidates = append(candidates, commEntry.Creation.Metadata.SharingInfo.ShareTitle)
				}
				candidates = append(candidates, commEntry.Creation.Metadata.Title)
			}
			candidates = append(candidates, commEntry.Creation.Description.String())
		}
		if commEntry.Image != nil {
			if commEntry.Image.Metadata != nil {
				candidates = append(candidates, commEntry.Image.Metadata.Title)
			}
			candidates = append(candidates, commEntry.Image.Description.String())
		}
	}
	if t := firstNonEmpty(candidates...); t != "" {
		return truncateRunes(t, 120)
	}
	return "即梦作品"
}

func extractJimengDescription(mwebItem *mwebEffectItem, commEntry *commCreativeEntry) string {
	var candidates []string
	if mwebItem != nil && mwebItem.CommonAttr != nil {
		candidates = append(candidates, mwebItem.CommonAttr.Description)
	}
	if commEntry != nil {
		if commEntry.Creation != nil {
			candidates = append(candidates, commEntry.Creation.Description.String())
		}
		if commEntry.Image != nil {
			candidates = append(candidates, commEntry.Image.Description.String())
		}
	}
	return firstNonEmpty(candidates...)
}

func extractJimengCover(mwebItem *mwebEffectItem, commEntry *commCreativeEntry) unified.Object {
	var rawCovers []string
	if mwebItem != nil {
		if mwebItem.CommonAttr != nil {
			rawCovers = append(rawCovers, mwebItem.CommonAttr.CoverURL)
		}
		if mwebItem.Video != nil {
			rawCovers = append(rawCovers, mwebItem.Video.CoverURL)
			if mwebItem.Video.OriginVideo != nil {
				rawCovers = append(rawCovers, mwebItem.Video.OriginVideo.CoverURL)
			}
		}
	}
	if commEntry != nil {
		if commEntry.Creation != nil && commEntry.Creation.Metadata != nil {
			rawCovers = append(rawCovers, commEntry.Creation.Metadata.CoverURL)
			if commEntry.Creation.Metadata.VideoInfo != nil {
				rawCovers = append(rawCovers, commEntry.Creation.Metadata.VideoInfo.CoverURL)
			}
		}
		if commEntry.Image != nil && commEntry.Image.Metadata != nil {
			rawCovers = append(rawCovers, commEntry.Image.Metadata.CoverURL)
		}
	}
	for _, raw := range rawCovers {
		if clean := sanitizeJimengMediaURL(raw); clean != "" {
			return buildCoverObject(clean)
		}
	}
	return nil
}

func buildJimengAuthor(mwebItem *mwebEffectItem, commEntry *commCreativeEntry) unified.Object {
	author := unified.Object{}
	if mwebItem != nil && mwebItem.Author != nil {
		if uid := strings.TrimSpace(mwebItem.Author.UID); uid != "" {
			author["id"] = uid
		}
		if name := strings.TrimSpace(mwebItem.Author.Name); name != "" {
			author["name"] = name
		}
		if av := sanitizeJimengMediaURL(mwebItem.Author.AvatarURL); av != "" {
			author["avatar"] = buildCoverObject(av)
		}
	}
	if len(author) == 0 && commEntry != nil {
		var ci *commCreatorInfo
		if commEntry.Creation != nil {
			ci = commEntry.Creation.CreatorInfo
		} else if commEntry.Image != nil {
			ci = commEntry.Image.CreatorInfo
		}
		if ci != nil {
			uid, name, rawAvatar := ci.resolved()
			if uid != "" {
				author["id"] = uid
			}
			if name != "" {
				author["name"] = name
			}
			if av := sanitizeJimengMediaURL(rawAvatar); av != "" {
				author["avatar"] = buildCoverObject(av)
			}
		}
	}
	if len(author) == 0 {
		return nil
	}
	return author
}

func extractJimengPublishedAt(mwebItem *mwebEffectItem, commEntry *commCreativeEntry) string {
	if mwebItem != nil && mwebItem.CommonAttr != nil && mwebItem.CommonAttr.CreateTime > 0 {
		return formatUnixTimestamp(mwebItem.CommonAttr.CreateTime)
	}
	if commEntry != nil {
		if commEntry.Creation != nil && commEntry.Creation.Metadata != nil && commEntry.Creation.Metadata.CreatedAt > 0 {
			return formatUnixTimestamp(commEntry.Creation.Metadata.CreatedAt)
		}
		if commEntry.Image != nil && commEntry.Image.Metadata != nil && commEntry.Image.Metadata.CreatedAt > 0 {
			return formatUnixTimestamp(commEntry.Image.Metadata.CreatedAt)
		}
	}
	return ""
}

func buildJimengStats(mwebItem *mwebEffectItem) unified.Object {
	if mwebItem == nil || mwebItem.Statistic == nil {
		return nil
	}
	stats := unified.Object{}
	if mwebItem.Statistic.PlayNum > 0 {
		stats["plays"] = unified.Object{"value": mwebItem.Statistic.PlayNum, "state": "known"}
	}
	if mwebItem.Statistic.FavoriteNum > 0 {
		stats["likes"] = unified.Object{"value": mwebItem.Statistic.FavoriteNum, "state": "known"}
	}
	if len(stats) == 0 {
		return nil
	}
	return stats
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

func inferImageExtAndMime(rawURL, formatHint string) (string, string) {
	hint := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(formatHint)), ".")
	switch hint {
	case "png":
		return "png", "image/png"
	case "webp":
		return "webp", "image/webp"
	case "gif":
		return "gif", "image/gif"
	case "jpg", "jpeg":
		return "jpg", "image/jpeg"
	}
	u, err := url.Parse(rawURL)
	if err == nil {
		ext := strings.TrimPrefix(strings.ToLower(path.Ext(u.Path)), ".")
		switch ext {
		case "png":
			return "png", "image/png"
		case "webp":
			return "webp", "image/webp"
		case "gif":
			return "gif", "image/gif"
		case "jpg", "jpeg":
			return "jpg", "image/jpeg"
		}
	}
	return "png", "image/png"
}

func buildVideoLabel(w, h int64, def string, isOrigin bool) string {
	if w > 0 && h > 0 {
		shortSide := w
		if h < shortSide {
			shortSide = h
		}
		label := strconv.FormatInt(shortSide, 10) + "p"
		if shortSide >= 2160 {
			label = "4K"
		} else if shortSide >= 1440 {
			label = "2K"
		}
		if isOrigin {
			return label + " 原画"
		}
		return label
	}
	d := strings.TrimSpace(def)
	if d != "" && !strings.EqualFold(d, "origin") {
		return d
	}
	if isOrigin {
		return "原画"
	}
	return "高清"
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
