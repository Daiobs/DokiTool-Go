package unified

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestCompiledSchemaMatchesInterpretedValidatorAndPublicViewImmutability(t *testing.T) {
	files, err := filepath.Glob(filepath.Join("..", "..", "..", "docs", "schema", "unified-v1", "examples", "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("failed to glob examples: %v", err)
	}
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		doc, err := Decode(raw)
		if err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		fast := compiledSchemaRoot.validFast(doc)
		slowErr := validateNode(doc, schemaDocument, "$", false)
		if fast != (slowErr == nil) {
			t.Fatalf("%s: compiled validFast=%v disagrees with slow=%v", filepath.Base(file), fast, slowErr)
		}
		// Verify PublicView never mutates caller input.
		snapshot := Clone(doc)
		_ = PublicView(doc, false, 1735689600)
		if !Equal(doc, snapshot) {
			t.Fatalf("%s: PublicView mutated input envelope", filepath.Base(file))
		}
	}

	// Adversarial invalid cases: compiledSchemaRoot.validFast MUST agree with slow validator.
	base := buildBenchEnvelope(1, 2)
	mutations := []struct {
		name   string
		mutate func(Object)
	}{
		{"float_for_integer_width", func(o Object) {
			Map(Map(Slice(Map(Slice(Map(o["data"])["items"])[0])["variants"])[0])["metadata"])["width"] = 1920.0
		}},
		{"negative_width", func(o Object) {
			Map(Map(Slice(Map(Slice(Map(o["data"])["items"])[0])["variants"])[0])["metadata"])["width"] = -1
		}},
		{"unknown_top_key", func(o Object) { o["extra"] = 1 }},
		{"bad_schema_version", func(o Object) { o["schema_version"] = "2.0" }},
		{"invalid_utf8_title", func(o Object) { Map(o["data"])["title"] = string([]byte{0xff, 0xfe}) }},
		{"invalid_uri", func(o Object) { Map(Map(o["data"])["cover"])["url"] = "not a url" }},
		{"invalid_timestamp", func(o Object) { Map(o["data"])["generated_at"] = "2026-01-01 00:00:00" }},
	}
	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			m := Clone(base)
			tc.mutate(m)
			fast := compiledSchemaRoot.validFast(m)
			slowErr := validateNode(m, schemaDocument, "$", false)
			if fast || slowErr == nil {
				t.Fatalf("%s: expected invalid; fast=%v slow=%v", tc.name, fast, slowErr)
			}
		})
	}
}

func buildBenchEnvelope(itemCount, variantsPerItem int) Object {
	items := make(Array, 0, itemCount)
	for i := 0; i < itemCount; i++ {
		variants := make(Array, 0, variantsPerItem)
		for j := 0; j < variantsPerItem; j++ {
			height := 360 + j*180
			width := height * 16 / 9
			variant := Object{
				"id":    fmt.Sprintf("v-%d-%d", i, j),
				"label": fmt.Sprintf("%dp", height),
				"metadata": Object{
					"width":     width,
					"height":    height,
					"fps":       30,
					"has_audio": true,
					"mime_type": "video/mp4",
					"container": "mp4",
					"extension": "mp4",
					"evidence":  "upstream",
				},
				"delivery": Object{
					"kind": "file",
					"sources": Array{
						Object{
							"id":         "s0",
							"url":        fmt.Sprintf("https://cdn.example.com/item-%d/v-%d.mp4", i, j),
							"size_bytes": 1024 * 1024 * (j + 1),
						},
					},
				},
			}
			variants = append(variants, variant)
		}
		items = append(items, Object{
			"id":       fmt.Sprintf("item-%03d", i),
			"type":     "video",
			"title":    fmt.Sprintf("Part %d", i+1),
			"variants": variants,
		})
	}
	data := Object{
		"platform":        "bilibili",
		"content_id":      "BV1benchmark123",
		"source_url":      "https://www.bilibili.com/video/BV1benchmark123",
		"title":           "Benchmark 100-part Playlist",
		"default_item_id": "item-000",
		"items":           items,
		"cover": Object{
			"url": "https://cdn.example.com/cover.jpg",
		},
	}
	return FinalizeData(data, 1735689600)
}

func BenchmarkPublicView100Items(b *testing.B) {
	env := buildBenchEnvelope(100, 4)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out := PublicView(env, false, 1735689600)
		if out["code"] != "OK" {
			b.Fatal("unexpected code")
		}
	}
}

func BenchmarkValidateStructure100Items(b *testing.B) {
	env := buildBenchEnvelope(100, 4)
	if err := ValidateStructure(env); err != nil {
		b.Fatalf("fixture invalid: %v", err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := ValidateStructure(env); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkValidateEnvelopeAt100Items(b *testing.B) {
	env := buildBenchEnvelope(100, 4)
	if err := ValidateEnvelopeAt(env, 1735689600); err != nil {
		b.Fatalf("fixture invalid: %v", err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := ValidateEnvelopeAt(env, 1735689600); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkPublicViewAndValidateSingleItem(b *testing.B) {
	env := buildBenchEnvelope(1, 6)
	if err := ValidateEnvelopeAt(env, 1735689600); err != nil {
		b.Fatalf("fixture invalid: %v", err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		out := PublicView(env, false, 1735689600)
		if err := ValidateEnvelopeAt(out, 1735689600); err != nil {
			b.Fatal(err)
		}
	}
}
