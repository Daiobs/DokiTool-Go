package douyin

import (
	"context"
	"strings"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

// isExperimentZjcdnHost identifies overseas zjcdn experiment nodes
// (`*-ov-experiment.zjcdn.com`) that reject browser CORS requests carrying an
// Origin header with HTTP 403. Keep them as last-resort fallbacks without
// marking them browser_fetch="allowed".
func isExperimentZjcdnHost(raw string) bool {
	host := urlHost(raw)
	return strings.HasSuffix(host, ".zjcdn.com") && strings.Contains(host, "-ov-experiment.")
}

// AllowedBrowserFetchURL reports whether raw is a direct HTTPS Douyin CDN media
// file URL (v*.douyinvod.com or non-experiment v*.zjcdn.com) that supports
// browser CORS Range reads without credentials. Redirect dispatchers such as
// aweme.snssdk.com or www.douyin.com /aweme/v1/play/ and CORS-403 experiment
// hosts (`*-ov-experiment.zjcdn.com`) are excluded so the browser never
// mistakes an un-CORS-readable route for a measurable file route.
func AllowedBrowserFetchURL(raw string) bool {
	return AllowedMediaURL(raw) && !isOriginalDispatcher(raw) && !isExperimentZjcdnHost(raw)
}

// PreparePublic annotates direct Douyin CDN file sources with
// browser_fetch="allowed" at the public API boundary, stably demotes CORS-403
// `*-ov-experiment.zjcdn.com` candidates behind healthy CDN routes (syncing
// item.default when demoted), and preserves frozen PHP baseline behavior.
func PreparePublic(ctx context.Context, platform string, payload unified.Object, now int64) (unified.Object, error) {
	if platform != "douyin" || payload["code"] != "OK" {
		return payload, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	result := unified.Clone(payload)
	data := unified.Map(result["data"])
	for _, rawItem := range unified.Slice(data["items"]) {
		item := unified.Map(rawItem)
		for _, rawVariant := range unified.Slice(item["variants"]) {
			variant := unified.Map(rawVariant)
			markDeliveryBrowserFetch(unified.Map(variant["delivery"]))
		}
		syncDemotedDefaultSource(item, now)
	}
	for _, rawAttachment := range unified.Slice(data["attachments"]) {
		resource := unified.Map(unified.Map(rawAttachment)["resource"])
		markDeliveryBrowserFetch(unified.Map(resource["delivery"]))
	}
	return result, nil
}

func markDeliveryBrowserFetch(delivery unified.Object) {
	if delivery == nil {
		return
	}
	switch unified.Str(delivery["kind"]) {
	case "file":
		sources := unified.Slice(delivery["sources"])
		var healthy, demoted unified.Array
		hasDemoted := false
		for _, rawSource := range sources {
			source := unified.Map(rawSource)
			if source == nil {
				healthy = append(healthy, rawSource)
				continue
			}
			rawURL := unified.Str(source["url"])
			if (source["access"] == nil || source["access"] == "direct") &&
				(source["browser_fetch"] == nil || source["browser_fetch"] == "unknown") &&
				AllowedBrowserFetchURL(rawURL) {
				source["browser_fetch"] = "allowed"
			}
			if (source["access"] == nil || source["access"] == "direct") && isExperimentZjcdnHost(rawURL) {
				hasDemoted = true
				demoted = append(demoted, rawSource)
			} else {
				healthy = append(healthy, rawSource)
			}
		}
		if hasDemoted && len(healthy) > 0 {
			delivery["sources"] = append(healthy, demoted...)
		}
	case "pair", "mux":
		for _, rawResource := range unified.Slice(delivery["resources"]) {
			markDeliveryBrowserFetch(unified.Map(unified.Map(rawResource)["delivery"]))
		}
	}
}

func syncDemotedDefaultSource(item unified.Object, now int64) {
	if item == nil {
		return
	}
	projection := unified.Map(item["default"])
	if projection == nil || !isExperimentZjcdnHost(unified.Str(projection["url"])) {
		return
	}
	variantID := projection["variant_id"]
	for _, rawVariant := range unified.Slice(item["variants"]) {
		variant := unified.Map(rawVariant)
		if variant == nil || !unified.Equal(variant["id"], variantID) {
			continue
		}
		delivery := unified.Map(variant["delivery"])
		if delivery == nil || unified.Str(delivery["kind"]) != "file" {
			return
		}
		for _, rawSource := range unified.Slice(delivery["sources"]) {
			src := unified.Map(rawSource)
			if src == nil || !unified.SourceUsable(src, now) {
				continue
			}
			rawURL := unified.Str(src["url"])
			if isExperimentZjcdnHost(rawURL) || !AllowedBrowserFetchURL(rawURL) {
				continue
			}
			if src["id"] != nil {
				projection["source_id"] = src["id"]
			}
			projection["url"] = src["url"]
			if src["access"] != nil {
				projection["access"] = src["access"]
			} else if projection["access"] != nil {
				projection["access"] = "direct"
			}
			if src["expires_at"] != nil {
				projection["expires_at"] = src["expires_at"]
			} else {
				delete(projection, "expires_at")
			}
			return
		}
		return
	}
}
