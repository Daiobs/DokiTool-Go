package kuaishou

import (
	"context"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/unified"
)

func TestPreparePublicUpgradesHTTPYximgsAtlasToHTTPS(t *testing.T) {
	t.Parallel()
	const legacyHTTP = "http://tx2.a.yximgs.com/ufile/atlas/NTIwMDk0_0.jpg"
	const wantHTTPS = "https://tx2.a.yximgs.com/ufile/atlas/NTIwMDk0_0.jpg"

	raw := unified.Object{
		"schema_version": "1.0",
		"code":           "OK",
		"data": unified.Object{
			"platform":   "kuaishou",
			"content_id": "3xabc",
			"items": []any{
				unified.Object{
					"id":    "img-1",
					"type":  "image",
					"state": "ready",
					"default": unified.Object{
						"id":    "v1",
						"state": "ready",
						"delivery": unified.Object{
							"kind": "file",
							"sources": []any{
								unified.Object{"id": "s1", "url": legacyHTTP},
							},
						},
					},
					"variants": []any{
						unified.Object{
							"id":    "v1",
							"state": "ready",
							"delivery": unified.Object{
								"kind": "file",
								"sources": []any{
									unified.Object{"id": "s1", "url": legacyHTTP},
								},
							},
						},
					},
				},
			},
		},
	}

	got, err := PreparePublic(context.Background(), "kuaishou", raw, 1762300800)
	if err != nil {
		t.Fatalf("PreparePublic returned error: %v", err)
	}
	item := unified.Map(unified.Slice(unified.Map(got["data"])["items"])[0])
	defSrc := unified.Map(unified.Slice(unified.Map(unified.Map(item["default"])["delivery"])["sources"])[0])
	varSrc := unified.Map(unified.Slice(unified.Map(unified.Map(unified.Slice(item["variants"])[0])["delivery"])["sources"])[0])
	for _, src := range []unified.Object{defSrc, varSrc} {
		if u := unified.Str(src["url"]); u != wantHTTPS {
			t.Fatalf("upgraded URL = %q, want %q", u, wantHTTPS)
		}
		if bf := unified.Str(src["browser_fetch"]); bf != "allowed" {
			t.Fatalf("browser_fetch = %q, want allowed", bf)
		}
	}
}
