package unified

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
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

func TestCompiledSchemaValidFastDifferentialAndBoundsHardening(t *testing.T) {
	base := buildBenchEnvelope(1, 2)
	if err := ValidateStructure(base); err != nil {
		t.Fatalf("base fixture invalid: %v", err)
	}

	assertParity := func(t *testing.T, name string, doc Object, wantValid bool) {
		t.Helper()
		fast := compiledSchemaRoot.validFast(doc)
		slowErr := validateNode(doc, schemaDocument, "$", false)
		slow := slowErr == nil
		if fast && !slow {
			t.Fatalf("%s: CRITICAL DIVERGENCE validFast=true while slow validateNode rejected (%v)", name, slowErr)
		}
		if fast != slow {
			t.Fatalf("%s: parity mismatch validFast=%v slow=%v (%v)", name, fast, slow, slowErr)
		}
		if fast != wantValid {
			t.Fatalf("%s: expected valid=%v, got %v (slowErr=%v)", name, wantValid, fast, slowErr)
		}
	}

	mutateMeta := func(field string, val any) Object {
		doc := Clone(base)
		data := Map(doc["data"])
		item := Map(Slice(data["items"])[0])
		variant := Map(Slice(item["variants"])[0])
		meta := Map(variant["metadata"])
		meta[field] = val
		return doc
	}

	mutateSource := func(field string, val any) Object {
		doc := Clone(base)
		data := Map(doc["data"])
		item := Map(Slice(data["items"])[0])
		variant := Map(Slice(item["variants"])[0])
		delivery := Map(variant["delivery"])
		source := Map(Slice(delivery["sources"])[0])
		source[field] = val
		return doc
	}

	hugeNeg := json.Number("-" + "1" + strings.Repeat("0", 400))
	hugePos := json.Number("1" + strings.Repeat("0", 400))

	// 1. Canonical Unified-v1 differential mutation matrix (boundary integers, floats,
	//    additionalProperties, oneOf, URLs, timestamps, UTF-8, required, enums).
	cases := []struct {
		name      string
		doc       Object
		wantValid bool
	}{
		{"valid_baseline", Clone(base), true},
		{"huge_neg_integer_width_must_fail_closed", mutateMeta("width", hugeNeg), false},
		{"huge_pos_integer_width_must_fail_closed", mutateMeta("width", hugePos), false},
		{"huge_neg_integer_size_bytes_must_fail_closed", mutateSource("size_bytes", hugeNeg), false},
		{"zero_width_violates_exclusive_or_min", mutateMeta("width", int64(0)), false},
		{"negative_width_int64", mutateMeta("width", int64(-1)), false},
		{"float64_rejected_for_integer_width", mutateMeta("width", float64(1920)), false},
		{"float32_rejected_for_integer_width", mutateMeta("width", float32(1920)), false},
		{"json_number_leading_zero_rejected", mutateMeta("width", json.Number("01920")), false},
		{"json_number_decimal_rejected_for_integer", mutateMeta("width", json.Number("1920.0")), false},
		{"json_number_neg_zero_rejected", mutateMeta("width", json.Number("-0")), false},
		{"uint64_max_safe_int_size_bytes", mutateSource("size_bytes", uint64(9007199254740991)), true},
		{"uint64_above_max_int64_bitrate_bps", mutateMeta("bitrate_bps", uint64(math.MaxInt64)+10), true},
		{"fps_float64_positive_valid", mutateMeta("fps", float64(59.94)), true},
		{"fps_float32_positive_valid", mutateMeta("fps", float32(29.97)), true},
		{"fps_zero_violates_exclusiveMinimum", mutateMeta("fps", float64(0)), false},
		{"fps_negative_float32_rejected", mutateMeta("fps", float32(-1.5)), false},
		{"fps_nan_rejected", mutateMeta("fps", math.NaN()), false},
		{"fps_inf_rejected", mutateMeta("fps", math.Inf(1)), false},
		{"fps_json_number_overflow_rejected", mutateMeta("fps", hugePos), false},
		{"unknown_additional_property_rejected", func() Object {
			d := Clone(base)
			d["rogue_field"] = "nope"
			return d
		}(), false},
		{"invalid_uri_format_rejected", func() Object {
			d := Clone(base)
			Map(d["data"])["source_url"] = "javascript:alert(1)"
			return d
		}(), false},
		{"invalid_utf8_string_rejected", func() Object {
			d := Clone(base)
			Map(d["data"])["title"] = string([]byte{0xff, 0xfe, 0xfd})
			return d
		}(), false},
		{"missing_required_code_rejected", func() Object {
			d := Clone(base)
			delete(d, "code")
			return d
		}(), false},
		{"invalid_enum_evidence_rejected", mutateMeta("evidence", "client_reported"), false},
		{"oneOf_both_data_and_error_rejected", func() Object {
			d := Clone(base)
			d["error"] = Object{"code": "INTERNAL_ERROR", "message": "boom", "retryable": false}
			return d
		}(), false},
		{"invalid_datetime_offset_rejected", func() Object {
			d := Clone(base)
			Map(d["data"])["published_at"] = "2025-01-01T00:00:00+25:00"
			return d
		}(), false},
		{"valid_datetime_offset_accepted", func() Object {
			d := Clone(base)
			Map(d["data"])["published_at"] = "2025-01-01T00:00:00+08:00"
			return d
		}(), true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assertParity(t, tc.name, tc.doc, tc.wantValid)
		})
	}

	// 2. Standalone schema differential test specifically for float32 rounding near large maximum
	//    (float32(1e11) has exact binary float64=99999997952 vs decimal "1e+11"=100000000000).
	numSchema := Object{
		"type":    "number",
		"maximum": json.Number("99999999000"),
	}
	compiledNum := compileSchemaDocument(numSchema)
	for _, val := range []any{
		float32(1e11),
		float32(9.9e10),
		float64(99999999000),
		float64(99999999001),
		json.Number("99999999000"),
		json.Number("99999999000.0001"),
		hugeNeg,
		hugePos,
		math.NaN(),
		math.Inf(1),
	} {
		fast := compiledNum.validFast(val)
		slow := validateNode(val, numSchema, "$", false) == nil
		if fast && !slow {
			t.Fatalf("number schema CRITICAL DIVERGENCE for %T(%v): validFast=true slow=false", val, val)
		}
		if fast != slow {
			t.Fatalf("number schema mismatch for %T(%v): validFast=%v slow=%v", val, val, fast, slow)
		}
	}
}
