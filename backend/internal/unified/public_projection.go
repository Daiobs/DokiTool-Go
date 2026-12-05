package unified

import (
	"encoding/json"
	"math/big"
	"strconv"
	"strings"
)

const maxPublicSourceSize = 9007199254740991

var maxPublicSourceSizeBig = big.NewInt(maxPublicSourceSize)

// projectPublicSources changes only Source fields on PublicView's deep copy.
// Raw observations and identities keep their PHP-compatible representation.
func projectPublicSources(data Object) {
	projectPublicSource(Map(data["cover"]))
	projectPublicSource(Map(Map(data["author"])["avatar"]))
	for _, value := range Slice(data["items"]) {
		item := Map(value)
		projectPublicSource(Map(item["cover"]))
		for _, value := range Slice(item["variants"]) {
			projectPublicDelivery(Map(Map(value)["delivery"]))
		}
	}
	for _, value := range Slice(data["attachments"]) {
		attachment := Map(value)
		projectPublicSource(Map(attachment["cover"]))
		projectPublicSource(Map(Map(attachment["author"])["avatar"]))
		projectPublicDelivery(Map(Map(attachment["resource"])["delivery"]))
	}
}

func projectPublicDelivery(delivery Object) {
	ForEachDeliverySources(delivery, func(sources Array) bool {
		for _, value := range sources {
			projectPublicSource(Map(value))
		}
		return true
	})
}

func projectPublicSource(source Object) {
	if source == nil {
		return
	}
	if access, exists := source["access"]; !exists || access == "direct" {
		if raw, ok := source["url"].(string); ok {
			if direct, _, found := strings.Cut(raw, "#"); found {
				// Do not parse/re-encode signed queries or decode escaped %23.
				source["url"] = direct
			}
		}
	}
	rawSize, exists := source["size_bytes"]
	if !exists || rawSize == nil {
		return
	}
	switch v := rawSize.(type) {
	case int:
		if int64(v) > maxPublicSourceSize {
			delete(source, "size_bytes")
		}
	case int64:
		if v > maxPublicSourceSize {
			delete(source, "size_bytes")
		}
	case int32:
		// Always within safe integer range.
	case uint:
		if uint64(v) > maxPublicSourceSize {
			delete(source, "size_bytes")
		}
	case uint64:
		if v > maxPublicSourceSize {
			delete(source, "size_bytes")
		}
	case json.Number:
		s := v.String()
		if isCanonicalIntegerText(s) {
			if n, err := strconv.ParseInt(s, 10, 64); err == nil {
				if n > maxPublicSourceSize {
					delete(source, "size_bytes")
				}
				return
			}
		}
		if size, valid := schemaNumber(rawSize); valid {
			if size.IsInt() && size.Sign() > 0 && size.Num().Cmp(maxPublicSourceSizeBig) > 0 {
				delete(source, "size_bytes")
			}
		}
	default:
		if size, valid := schemaNumber(rawSize); valid {
			// Keep malformed values for validation to reject. Only an exact
			// positive integer outside the browser's safe range is omitted.
			if size.IsInt() && size.Sign() > 0 && size.Num().Cmp(maxPublicSourceSizeBig) > 0 {
				delete(source, "size_bytes")
			}
		}
	}
}
