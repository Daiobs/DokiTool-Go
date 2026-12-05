package ytgeneric

import (
	"fmt"
	"strings"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/catalog"
	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func unifiedStrings(raw any) []string {
	items := unified.Slice(raw)
	if len(items) == 0 {
		return nil
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		if s := unified.Str(item); s != "" {
			out = append(out, s)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func mustSiteFromCatalog(id string, policy SiteSpec) SiteSpec {
	entry, ok := catalog.ExtraPlatform(id)
	if !ok {
		panic(fmt.Sprintf("ytgeneric: missing static catalog metadata for site %q", id))
	}
	policy.PlatformID = id
	policy.Name = unified.Str(entry["name"])
	policy.SiteURL = unified.Str(entry["site_url"])
	policy.Icon = unified.Str(entry["icon"])
	policy.CatalogDomains = unifiedStrings(entry["domains"])
	policy.CatalogExactDomains = unifiedStrings(entry["exact_domains"])
	return policy
}

var builtinSites = []SiteSpec{
	mustSiteFromCatalog("facebook", SiteSpec{
		InputHosts:                   []string{"www.facebook.com"},
		MediaHostSuffix:              []string{".fbcdn.net"},
		Extractors:                   []string{"facebook", "facebook:reel"},
		MaxEntries:                   4,
		EnableDASHMux:                true,
		AllowCodecLessProgressiveMP4: true,
	}),
	mustSiteFromCatalog("tumblr", SiteSpec{
		InputHosts:                   []string{".tumblr.com"},
		MediaHostSuffix:              []string{".media.tumblr.com"},
		Extractors:                   []string{"Tumblr"},
		MaxEntries:                   4,
		AllowCodecLessProgressiveMP4: true,
	}),
}

// retiredSiteIDs lists formerly supported ytgeneric site IDs that ParseSitesEnv
// skips without failing startup so existing deployments carrying legacy
// DOKITOOL_YTDLP_SITES values (e.g. facebook,tumblr,dailymotion) remain safe
// across rollout and rollback before environment cleanup.
var retiredSiteIDs = map[string]bool{
	"dailymotion": true,
}

func cloneSiteSpec(s SiteSpec) SiteSpec {
	s.CatalogDomains = append([]string(nil), s.CatalogDomains...)
	s.CatalogExactDomains = append([]string(nil), s.CatalogExactDomains...)
	s.InputHosts = append([]string(nil), s.InputHosts...)
	s.OutboundHosts = append([]string(nil), s.OutboundHosts...)
	s.MediaHostSuffix = append([]string(nil), s.MediaHostSuffix...)
	s.Extractors = append([]string(nil), s.Extractors...)
	return s
}

// KnownSiteIDs returns the canonical IDs of all hardcoded ytgeneric platforms.
func KnownSiteIDs() []string {
	ids := make([]string, 0, len(builtinSites))
	for _, s := range builtinSites {
		ids = append(ids, s.PlatformID)
	}
	return ids
}

// LookupSite returns a copy of the hardcoded SiteSpec for id when registered.
func LookupSite(id string) (SiteSpec, bool) {
	for _, s := range builtinSites {
		if s.PlatformID == id {
			return cloneSiteSpec(s), true
		}
	}
	return SiteSpec{}, false
}

// ParseSitesEnv parses DOKITOOL_YTDLP_SITES (comma-separated, default empty).
// Retired site IDs (such as "dailymotion") are ignored gracefully; any empty
// token or unknown site ID returns an error so process startup fails closed.
func ParseSitesEnv(raw string) ([]SiteSpec, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	tokens := strings.Split(trimmed, ",")
	specs := make([]SiteSpec, 0, len(tokens))
	seen := make(map[string]bool, len(tokens))
	for _, token := range tokens {
		id := strings.TrimSpace(token)
		if id == "" {
			return nil, fmt.Errorf("DOKITOOL_YTDLP_SITES must not contain empty site entries")
		}
		if retiredSiteIDs[id] {
			continue
		}
		spec, ok := LookupSite(id)
		if !ok {
			return nil, fmt.Errorf("DOKITOOL_YTDLP_SITES contains unknown site %q (supported: %s)", id, strings.Join(KnownSiteIDs(), ", "))
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		specs = append(specs, spec)
	}
	return specs, nil
}
