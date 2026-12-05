package unified

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"math/big"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// The generated resource is an exact copy of the canonical repository schema.
// A test detects drift; neither Go code nor a second hand-maintained schema is
// allowed to redefine the public contract.
//
//go:generate go run generate_schema.go
//go:embed unified-v1.generated.schema.json
var embeddedSchema []byte

var schemaDocument Object
var compiledSchemaRoot *compiledNode

func init() {
	schema, err := Decode(embeddedSchema)
	if err != nil {
		panic("invalid embedded unified-v1 schema: " + err.Error())
	}
	if err := ValidateSchemaDefinition(schema); err != nil {
		panic("unsupported embedded unified-v1 schema: " + err.Error())
	}
	schemaDocument = schema
	compiledSchemaRoot = compileSchemaDocument(schemaDocument)
}

func SchemaBytes() []byte { return append([]byte(nil), embeddedSchema...) }

// ValidateStructure implements the keywords used by the canonical schema.
// Independent Draft 2020-12 validation remains an external acceptance check.
func ValidateStructure(value any) error {
	if compiledSchemaRoot != nil && compiledSchemaRoot.validFast(value) {
		return nil
	}
	return validateNode(value, schemaDocument, "$", false)
}

// isCanonicalIntegerText matches `^-?(?:0|[1-9][0-9]*)$` without regexp overhead.
func isCanonicalIntegerText(s string) bool {
	n := len(s)
	if n == 0 {
		return false
	}
	i := 0
	if s[0] == '-' {
		if n == 1 {
			return false
		}
		i = 1
	}
	if s[i] == '0' {
		return i == n-1
	}
	if s[i] < '1' || s[i] > '9' {
		return false
	}
	for i++; i < n; i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

const (
	schemaTypeAny uint8 = iota
	schemaTypeObject
	schemaTypeArray
	schemaTypeString
	schemaTypeInteger
	schemaTypeNumber
	schemaTypeBoolean
	schemaTypeNull
)

const (
	schemaFormatNone uint8 = iota
	schemaFormatDateTime
	schemaFormatURI
)

const maxExactFloatInt = 1 << 52

type compiledNumBound struct {
	set   bool
	rat   *big.Rat
	i64   int64
	i64OK bool
	f64OK bool
	f64   float64
}

func compileNumBound(raw any) compiledNumBound {
	if raw == nil {
		return compiledNumBound{}
	}
	rat, ok := schemaNumber(raw)
	if !ok {
		return compiledNumBound{}
	}
	b := compiledNumBound{set: true, rat: rat}
	if rat.IsInt() && rat.Num().IsInt64() {
		iv := rat.Num().Int64()
		b.i64 = iv
		b.i64OK = true
		if iv >= -maxExactFloatInt && iv <= maxExactFloatInt {
			b.f64 = float64(iv)
			b.f64OK = true
		}
	}
	return b
}

type compiledNode struct {
	ref *compiledNode

	oneOf []*compiledNode
	anyOf []*compiledNode

	hasConst    bool
	constVal    any
	enumVals    []any
	enumStrings map[string]struct{}

	typeCode uint8

	hasMinProps           bool
	minProps              int
	required              []string
	properties            map[string]*compiledNode
	propertyNames         *compiledNode
	denyAdditionalProps   bool
	additionalPropsSchema *compiledNode

	hasMinItems bool
	minItems    int
	hasMaxItems bool
	maxItems    int
	uniqueItems bool
	items       *compiledNode

	hasMinLen    bool
	minLen       int
	hasMaxLen    bool
	maxLen       int
	pattern      *regexp.Regexp
	patternMatch func(string) bool
	formatCode   uint8

	hasNumBounds bool
	minBound     compiledNumBound
	exclMinBound compiledNumBound
	maxBound     compiledNumBound
}

func compileSchemaDocument(doc Object) *compiledNode {
	defsRaw := Map(doc["$defs"])
	defs := make(map[string]*compiledNode, len(defsRaw))
	for name := range defsRaw {
		defs[name] = &compiledNode{}
	}
	for name, raw := range defsRaw {
		populateCompiledNode(defs[name], Map(raw), defs)
	}
	root := &compiledNode{}
	populateCompiledNode(root, doc, defs)
	return root
}

func compileSubNode(node Object, defs map[string]*compiledNode) *compiledNode {
	if node == nil {
		return nil
	}
	out := &compiledNode{}
	populateCompiledNode(out, node, defs)
	return out
}

func populateCompiledNode(dst *compiledNode, node Object, defs map[string]*compiledNode) {
	if node == nil {
		return
	}
	if reference := Str(node["$ref"]); reference != "" {
		const prefix = "#/$defs/"
		if strings.HasPrefix(reference, prefix) {
			dst.ref = defs[strings.TrimPrefix(reference, prefix)]
		}
		return
	}
	if alts := Slice(node["oneOf"]); alts != nil {
		dst.oneOf = make([]*compiledNode, 0, len(alts))
		for _, alt := range alts {
			dst.oneOf = append(dst.oneOf, compileSubNode(Map(alt), defs))
		}
		return
	}
	if alts := Slice(node["anyOf"]); alts != nil {
		dst.anyOf = make([]*compiledNode, 0, len(alts))
		for _, alt := range alts {
			dst.anyOf = append(dst.anyOf, compileSubNode(Map(alt), defs))
		}
		return
	}
	if wanted, exists := node["const"]; exists {
		dst.hasConst = true
		dst.constVal = wanted
	}
	if enumeration := Slice(node["enum"]); enumeration != nil {
		dst.enumVals = enumeration
		allStrings := len(enumeration) > 0
		for _, allowed := range enumeration {
			if _, ok := allowed.(string); !ok {
				allStrings = false
				break
			}
		}
		if allStrings {
			dst.enumStrings = make(map[string]struct{}, len(enumeration))
			for _, allowed := range enumeration {
				dst.enumStrings[allowed.(string)] = struct{}{}
			}
		}
	}
	switch Str(node["type"]) {
	case "object":
		dst.typeCode = schemaTypeObject
		if minimum, ok := Numeric(node["minProperties"]); ok {
			dst.hasMinProps = true
			dst.minProps = int(minimum)
		}
		if reqs := Slice(node["required"]); len(reqs) > 0 {
			dst.required = make([]string, 0, len(reqs))
			for _, r := range reqs {
				dst.required = append(dst.required, Str(r))
			}
		}
		if props := Map(node["properties"]); len(props) > 0 {
			dst.properties = make(map[string]*compiledNode, len(props))
			for k, v := range props {
				dst.properties[k] = compileSubNode(Map(v), defs)
			}
		}
		if names := Map(node["propertyNames"]); names != nil {
			dst.propertyNames = compileSubNode(names, defs)
		}
		if add, exists := node["additionalProperties"]; exists {
			if add == false {
				dst.denyAdditionalProps = true
			} else if addObj := Map(add); addObj != nil {
				dst.additionalPropsSchema = compileSubNode(addObj, defs)
			}
		}
	case "array":
		dst.typeCode = schemaTypeArray
		if minimum, ok := Numeric(node["minItems"]); ok {
			dst.hasMinItems = true
			dst.minItems = int(minimum)
		}
		if maximum, ok := Numeric(node["maxItems"]); ok {
			dst.hasMaxItems = true
			dst.maxItems = int(maximum)
		}
		dst.uniqueItems = node["uniqueItems"] == true
		if itemSchema := Map(node["items"]); itemSchema != nil {
			dst.items = compileSubNode(itemSchema, defs)
		}
	case "string":
		dst.typeCode = schemaTypeString
		if minimum, ok := Numeric(node["minLength"]); ok {
			dst.hasMinLen = true
			dst.minLen = int(minimum)
		}
		if maximum, ok := Numeric(node["maxLength"]); ok {
			dst.hasMaxLen = true
			dst.maxLen = int(maximum)
		}
		if pattern := Str(node["pattern"]); pattern != "" {
			if fast := compiledPatternMatcher(pattern); fast != nil {
				dst.patternMatch = fast
			} else if re, err := compileSchemaPattern(pattern); err == nil {
				dst.pattern = re
			}
		}
		switch Str(node["format"]) {
		case "date-time":
			dst.formatCode = schemaFormatDateTime
		case "uri":
			dst.formatCode = schemaFormatURI
		}
	case "integer":
		dst.typeCode = schemaTypeInteger
	case "number":
		dst.typeCode = schemaTypeNumber
	case "boolean":
		dst.typeCode = schemaTypeBoolean
	case "null":
		dst.typeCode = schemaTypeNull
	}
	dst.minBound = compileNumBound(node["minimum"])
	dst.exclMinBound = compileNumBound(node["exclusiveMinimum"])
	dst.maxBound = compileNumBound(node["maximum"])
	dst.hasNumBounds = dst.minBound.set || dst.exclMinBound.set || dst.maxBound.set
}

func (n *compiledNode) checkInt64Bounds(v int64, raw any) bool {
	if !n.hasNumBounds {
		return true
	}
	if n.minBound.set {
		if n.minBound.i64OK {
			if v < n.minBound.i64 {
				return false
			}
		} else if !n.checkSlowBounds(raw) {
			return false
		}
	}
	if n.exclMinBound.set {
		if n.exclMinBound.i64OK {
			if v <= n.exclMinBound.i64 {
				return false
			}
		} else if !n.checkSlowBounds(raw) {
			return false
		}
	}
	if n.maxBound.set {
		if n.maxBound.i64OK {
			if v > n.maxBound.i64 {
				return false
			}
		} else if !n.checkSlowBounds(raw) {
			return false
		}
	}
	return true
}

func (n *compiledNode) checkFloat64Bounds(v float64, raw any) bool {
	if !n.hasNumBounds {
		return true
	}
	if n.minBound.set {
		if n.minBound.f64OK {
			if v < n.minBound.f64 {
				return false
			}
		} else if !n.checkSlowBounds(raw) {
			return false
		}
	}
	if n.exclMinBound.set {
		if n.exclMinBound.f64OK {
			if v <= n.exclMinBound.f64 {
				return false
			}
		} else if !n.checkSlowBounds(raw) {
			return false
		}
	}
	if n.maxBound.set {
		if n.maxBound.f64OK {
			if v > n.maxBound.f64 {
				return false
			}
		} else if !n.checkSlowBounds(raw) {
			return false
		}
	}
	return true
}

func (n *compiledNode) checkSlowBounds(raw any) bool {
	num, ok := schemaNumber(raw)
	if !ok {
		return false
	}
	if n.minBound.set && num.Cmp(n.minBound.rat) < 0 {
		return false
	}
	if n.exclMinBound.set && num.Cmp(n.exclMinBound.rat) <= 0 {
		return false
	}
	if n.maxBound.set && num.Cmp(n.maxBound.rat) > 0 {
		return false
	}
	return true
}

func (n *compiledNode) validFast(value any) bool {
	if n == nil {
		return true
	}
	if n.ref != nil {
		return n.ref.validFast(value)
	}
	if len(n.oneOf) > 0 {
		matches := 0
		for _, alt := range n.oneOf {
			if alt.validFast(value) {
				matches++
				if matches > 1 {
					return false
				}
			}
		}
		return matches == 1
	}
	if len(n.anyOf) > 0 {
		for _, alt := range n.anyOf {
			if alt.validFast(value) {
				return true
			}
		}
		return false
	}
	if n.hasConst && !Equal(value, n.constVal) {
		return false
	}
	if n.enumStrings != nil {
		s, ok := value.(string)
		if !ok {
			return false
		}
		if _, found := n.enumStrings[s]; !found {
			return false
		}
	} else if len(n.enumVals) > 0 {
		found := false
		for _, allowed := range n.enumVals {
			if Equal(value, allowed) {
				found = true
				break
			}
		}
		if !found {
			return false
		}
	}
	switch n.typeCode {
	case schemaTypeObject:
		obj, ok := value.(map[string]any)
		if !ok || obj == nil {
			return false
		}
		if n.hasMinProps && len(obj) < n.minProps {
			return false
		}
		for _, req := range n.required {
			if _, exists := obj[req]; !exists {
				return false
			}
		}
		for key, childVal := range obj {
			if n.propertyNames != nil && !n.propertyNames.validFast(key) {
				return false
			}
			if childSchema := n.properties[key]; childSchema != nil {
				if !childSchema.validFast(childVal) {
					return false
				}
			} else if n.denyAdditionalProps {
				return false
			} else if n.additionalPropsSchema != nil {
				if !n.additionalPropsSchema.validFast(childVal) {
					return false
				}
			}
		}
		return true
	case schemaTypeArray:
		values := Slice(value)
		if values == nil {
			return false
		}
		if n.hasMinItems && len(values) < n.minItems {
			return false
		}
		if n.hasMaxItems && len(values) > n.maxItems {
			return false
		}
		for i, child := range values {
			if n.uniqueItems {
				for _, prior := range values[:i] {
					if Equal(prior, child) {
						return false
					}
				}
			}
			if n.items != nil && !n.items.validFast(child) {
				return false
			}
		}
		return true
	case schemaTypeString:
		text, ok := value.(string)
		if !ok {
			return false
		}
		if !utf8.ValidString(text) {
			return false
		}
		if n.hasMinLen || n.hasMaxLen {
			rc := utf8.RuneCountInString(text)
			if n.hasMinLen && rc < n.minLen {
				return false
			}
			if n.hasMaxLen && rc > n.maxLen {
				return false
			}
		}
		if n.patternMatch != nil {
			if !n.patternMatch(text) {
				return false
			}
		} else if n.pattern != nil && !n.pattern.MatchString(text) {
			return false
		}
		switch n.formatCode {
		case schemaFormatDateTime:
			if _, ok := parseContractTime(text); !ok {
				return false
			}
		case schemaFormatURI:
			if MediaURL(text) != text {
				return false
			}
		}
		return true
	case schemaTypeInteger:
		switch v := value.(type) {
		case int:
			return n.checkInt64Bounds(int64(v), value)
		case int64:
			return n.checkInt64Bounds(v, value)
		case int32:
			return n.checkInt64Bounds(int64(v), value)
		case uint:
			if uint64(v) <= math.MaxInt64 {
				return n.checkInt64Bounds(int64(v), value)
			}
			return n.checkSlowBounds(value)
		case uint64:
			if v <= math.MaxInt64 {
				return n.checkInt64Bounds(int64(v), value)
			}
			return n.checkSlowBounds(value)
		case json.Number:
			s := v.String()
			if !isCanonicalIntegerText(s) {
				return false
			}
			if iv, err := strconv.ParseInt(s, 10, 64); err == nil {
				if !n.hasNumBounds {
					return true
				}
				return n.checkInt64Bounds(iv, value)
			}
			if _, finite := Numeric(value); !finite {
				return false
			}
			if !n.hasNumBounds {
				return true
			}
			return n.checkSlowBounds(value)
		default:
			return false
		}
	case schemaTypeNumber:
		switch v := value.(type) {
		case int:
			return n.checkInt64Bounds(int64(v), value)
		case int64:
			return n.checkInt64Bounds(v, value)
		case int32:
			return n.checkInt64Bounds(int64(v), value)
		case uint:
			if uint64(v) <= math.MaxInt64 {
				return n.checkInt64Bounds(int64(v), value)
			}
			return n.checkSlowBounds(value)
		case uint64:
			if v <= math.MaxInt64 {
				return n.checkInt64Bounds(int64(v), value)
			}
			return n.checkSlowBounds(value)
		case float64:
			if math.IsNaN(v) || math.IsInf(v, 0) {
				return false
			}
			return n.checkFloat64Bounds(v, value)
		case float32:
			f := float64(v)
			if math.IsNaN(f) || math.IsInf(f, 0) {
				return false
			}
			if !n.hasNumBounds {
				return true
			}
			// Delegate bounded float32 values to exact slow bounds so formatting
			// matches validateNode's numberText(float32) representation identically.
			return n.checkSlowBounds(value)
		case json.Number:
			if _, ok := schemaNumber(value); !ok {
				return false
			}
			if !n.hasNumBounds {
				return true
			}
			return n.checkSlowBounds(value)
		default:
			return false
		}
	case schemaTypeBoolean:
		_, ok := value.(bool)
		return ok
	case schemaTypeNull:
		return value == nil
	default:
		return true
	}
}

func sortedObjectKeys(object Object) []string {
	keys := make([]string, 0, len(object))
	for key := range object {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func schemaNumber(value any) (*big.Rat, bool) {
	text, ok := numberText(value)
	if !ok {
		return nil, false
	}
	if _, finite := Numeric(value); !finite {
		return nil, false
	}
	number, ok := new(big.Rat).SetString(text)
	return number, ok
}

func schemaInteger(value any) bool {
	switch value.(type) {
	case float32, float64:
		return false
	}
	text, ok := numberText(value)
	if !ok {
		return false
	}
	// Preserve the PHP runtime's integer wire values. Numeric strings and
	// floating point observations are not integer metadata, even when integral.
	if !integerSpelling.MatchString(text) {
		return false
	}
	_, finite := Numeric(value)
	return finite
}

var integerSpelling = regexp.MustCompile(`^-?(?:0|[1-9][0-9]*)$`)

// isRE2Space reports whether b matches Go RE2 `\s` (`[\t\n\f\r ]`).
func isRE2Space(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\f' || b == '\r'
}

// isValidTimestampSpelling matches
// `^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$`
// without regexp overhead.
func isValidTimestampSpelling(raw string) bool {
	n := len(raw)
	if n < 20 {
		return false
	}
	if !isASCIIDigit(raw[0]) || !isASCIIDigit(raw[1]) || !isASCIIDigit(raw[2]) || !isASCIIDigit(raw[3]) ||
		raw[4] != '-' ||
		!isASCIIDigit(raw[5]) || !isASCIIDigit(raw[6]) ||
		raw[7] != '-' ||
		!isASCIIDigit(raw[8]) || !isASCIIDigit(raw[9]) ||
		raw[10] != 'T' ||
		!isASCIIDigit(raw[11]) || !isASCIIDigit(raw[12]) ||
		raw[13] != ':' ||
		!isASCIIDigit(raw[14]) || !isASCIIDigit(raw[15]) ||
		raw[16] != ':' ||
		!isASCIIDigit(raw[17]) || !isASCIIDigit(raw[18]) {
		return false
	}
	i := 19
	if i < n && raw[i] == '.' {
		i++
		fracStart := i
		for i < n && isASCIIDigit(raw[i]) {
			i++
		}
		if i == fracStart {
			return false
		}
	}
	if i == n-1 && raw[i] == 'Z' {
		return true
	}
	if i+6 == n && (raw[i] == '+' || raw[i] == '-') &&
		isASCIIDigit(raw[i+1]) && isASCIIDigit(raw[i+2]) &&
		raw[i+3] == ':' &&
		isASCIIDigit(raw[i+4]) && isASCIIDigit(raw[i+5]) {
		return true
	}
	return false
}

func matchHTTPOrHTTPSURLPattern(s string) bool {
	n := len(s)
	var pos int
	if n >= 8 &&
		(s[0] == 'h' || s[0] == 'H') &&
		(s[1] == 't' || s[1] == 'T') &&
		(s[2] == 't' || s[2] == 'T') &&
		(s[3] == 'p' || s[3] == 'P') {
		if (s[4] == 's' || s[4] == 'S') && s[5] == ':' && s[6] == '/' && s[7] == '/' {
			pos = 8
		} else if s[4] == ':' && s[5] == '/' && s[6] == '/' {
			pos = 7
		} else {
			return false
		}
	} else {
		return false
	}
	if pos >= n {
		return false
	}
	first := s[pos]
	if isRE2Space(first) || first == '/' || first == '?' || first == '#' {
		return false
	}
	for i := pos + 1; i < n; i++ {
		if isRE2Space(s[i]) {
			return false
		}
	}
	return true
}

func matchAPIPathPattern(s string) bool {
	if !strings.HasPrefix(s, "/api/") {
		return false
	}
	for i := 5; i < len(s); i++ {
		if isRE2Space(s[i]) {
			return false
		}
	}
	return true
}

func matchLowerAlnumPattern(s string) bool {
	if len(s) == 0 {
		return false
	}
	for i := 0; i < len(s); i++ {
		b := s[i]
		if !((b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')) {
			return false
		}
	}
	return true
}

func isMIMEPartByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '.' || b == '+' || b == '-'
}

func matchMIMEPattern(s string) bool {
	slash := strings.IndexByte(s, '/')
	if slash <= 0 || slash >= len(s)-1 {
		return false
	}
	for i := 0; i < slash; i++ {
		if !isMIMEPartByte(s[i]) {
			return false
		}
	}
	for i := slash + 1; i < len(s); i++ {
		if !isMIMEPartByte(s[i]) {
			return false
		}
	}
	return true
}

func matchPlatformIDPattern(s string) bool {
	if len(s) == 0 || s[0] < 'a' || s[0] > 'z' {
		return false
	}
	for i := 1; i < len(s); i++ {
		b := s[i]
		if !((b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_') {
			return false
		}
	}
	return true
}

func matchDirectHTTPSURLPattern(s string) bool {
	if !strings.HasPrefix(s, "https://") {
		return false
	}
	i := 8
	n := len(s)
	hostStart := i
	for i < n && s[i] != '/' {
		b := s[i]
		if isRE2Space(b) || b == '?' || b == '#' {
			return false
		}
		i++
	}
	if i == hostStart || i >= n || s[i] != '/' {
		return false
	}
	for i++; i < n; i++ {
		b := s[i]
		if isRE2Space(b) || b == '#' {
			return false
		}
	}
	return true
}

// compiledPatternMatcher returns a zero-allocation ASCII matcher for the exact
// closed set of regex patterns defined in unified-v1.schema.json, falling back
// to compiled regexp.Regexp for any other pattern.
func compiledPatternMatcher(pattern string) func(string) bool {
	switch pattern {
	case `^(?i:https?)://[^\s/?#]+(?:[^\s]*)$`:
		return matchHTTPOrHTTPSURLPattern
	case `^/api/[^\s]*$`:
		return matchAPIPathPattern
	case `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$`:
		return isValidTimestampSpelling
	case `^[a-z0-9]+$`:
		return matchLowerAlnumPattern
	case `^[a-z0-9.+-]+/[a-z0-9.+-]+$`:
		return matchMIMEPattern
	case `^[a-z][a-z0-9_]*$`:
		return matchPlatformIDPattern
	case `^https://[^\s/?#]+/[^\s#]*$`:
		return matchDirectHTTPSURLPattern
	default:
		return nil
	}
}

func parseContractTime(raw string) (time.Time, bool) {
	if !isValidTimestampSpelling(raw) || strings.HasPrefix(raw, "0000-") {
		return time.Time{}, false
	}
	if raw[len(raw)-1] != 'Z' {
		offset := raw[len(raw)-6:]
		hours := int(offset[1]-'0')*10 + int(offset[2]-'0')
		minutes := int(offset[4]-'0')*10 + int(offset[5]-'0')
		if hours > 23 || minutes > 59 {
			return time.Time{}, false
		}
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	return t, err == nil
}

// schemaPatterns memoizes compiled "pattern" keywords. Patterns come from the
// embedded contract (a small fixed set), so the cache stays bounded while hot
// envelope validation no longer recompiles the same regular expressions.
var schemaPatterns sync.Map // pattern string -> *regexp.Regexp

func compileSchemaPattern(pattern string) (*regexp.Regexp, error) {
	if cached, ok := schemaPatterns.Load(pattern); ok {
		return cached.(*regexp.Regexp), nil
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		return nil, err
	}
	actual, _ := schemaPatterns.LoadOrStore(pattern, re)
	return actual.(*regexp.Regexp), nil
}

func validateSchemaNode(value any, node Object, path string) error {
	return validateNode(value, node, path, true)
}

func validateNode(value any, node Object, path string, audit bool) error {
	fail := func(message string) error { return fmt.Errorf("%s: %s", path, message) }
	if audit {
		if err := auditSchemaKeywords(node, path); err != nil {
			return err
		}
	}
	if reference := Str(node["$ref"]); reference != "" {
		const prefix = "#/$defs/"
		if !strings.HasPrefix(reference, prefix) {
			return fail("unsupported schema reference")
		}
		definition := Map(Map(schemaDocument["$defs"])[strings.TrimPrefix(reference, prefix)])
		if definition == nil {
			return fail("unknown schema reference")
		}
		return validateNode(value, definition, path, false)
	}
	if alternatives, one := Slice(node["oneOf"]), true; alternatives != nil || Slice(node["anyOf"]) != nil {
		if alternatives == nil {
			alternatives, one = Slice(node["anyOf"]), false
		}
		matches := 0
		for _, alternative := range alternatives {
			if validateNode(value, Map(alternative), path, audit) == nil {
				matches++
			}
		}
		if (one && matches != 1) || (!one && matches == 0) {
			return fail("invalid schema branch")
		}
		return nil
	}
	if wanted, exists := node["const"]; exists && !Equal(value, wanted) {
		return fail("invalid constant")
	}
	if enumeration := Slice(node["enum"]); enumeration != nil {
		found := false
		for _, allowed := range enumeration {
			found = found || Equal(value, allowed)
		}
		if !found {
			return fail("invalid enum")
		}
	}
	typeName := Str(node["type"])
	valid := true
	switch typeName {
	case "object":
		valid = Map(value) != nil
	case "array":
		valid = Slice(value) != nil
	case "string":
		_, valid = value.(string)
	case "integer":
		valid = schemaInteger(value)
	case "number":
		_, valid = schemaNumber(value)
	case "boolean":
		_, valid = value.(bool)
	case "null":
		valid = value == nil
	case "":
	default:
		valid = false
	}
	if !valid {
		return fail("invalid type")
	}
	if typeName == "object" {
		object := Map(value)
		if minimum, ok := Numeric(node["minProperties"]); ok && float64(len(object)) < minimum {
			return fail("too few properties")
		}
		for _, required := range Slice(node["required"]) {
			if _, exists := object[Str(required)]; !exists {
				return fail("missing " + Str(required))
			}
		}
		properties := Map(node["properties"])
		for _, key := range sortedObjectKeys(object) {
			if names := Map(node["propertyNames"]); names != nil {
				if err := validateNode(key, names, path+".[property]", audit); err != nil {
					return err
				}
			}
			if child := Map(properties[key]); child != nil {
				if err := validateNode(object[key], child, path+"."+key, audit); err != nil {
					return err
				}
			} else if node["additionalProperties"] == false {
				return fail("unknown " + key)
			} else if child := Map(node["additionalProperties"]); child != nil {
				if err := validateNode(object[key], child, path+"."+key, audit); err != nil {
					return err
				}
			}
		}
	}
	if typeName == "array" {
		values := Slice(value)
		if minimum, ok := Numeric(node["minItems"]); ok && float64(len(values)) < minimum {
			return fail("too few array items")
		}
		if maximum, ok := Numeric(node["maxItems"]); ok && float64(len(values)) > maximum {
			return fail("too many array items")
		}
		for index, child := range values {
			if node["uniqueItems"] == true {
				for _, prior := range values[:index] {
					if Equal(prior, child) {
						return fail("duplicate array item")
					}
				}
			}
			if err := validateNode(child, Map(node["items"]), fmt.Sprintf("%s[%d]", path, index), audit); err != nil {
				return err
			}
		}
	}
	if typeName == "string" {
		text := Str(value)
		if !utf8.ValidString(text) {
			return fail("invalid UTF-8")
		}
		length := float64(utf8.RuneCountInString(text))
		if minimum, ok := Numeric(node["minLength"]); ok && length < minimum {
			return fail("text too short")
		}
		if maximum, ok := Numeric(node["maxLength"]); ok && length > maximum {
			return fail("text too long")
		}
		if pattern := Str(node["pattern"]); pattern != "" {
			re, err := compileSchemaPattern(pattern)
			if err != nil {
				return fail("unsupported schema pattern")
			}
			if !re.MatchString(text) {
				return fail("invalid pattern")
			}
		}
		switch Str(node["format"]) {
		case "date-time":
			if _, ok := parseContractTime(text); !ok {
				return fail("invalid RFC3339 timestamp")
			}
		case "uri":
			// Use the same raw HTTP(S) boundary as PHP's FILTER_VALIDATE_URL.
			// net/url would both admit invalid DNS labels/raw Unicode and reject
			// some percent bytes that PHP preserves in transport URLs.
			if MediaURL(text) != text {
				return fail("invalid absolute URI")
			}
		}
	}
	if number, ok := schemaNumber(value); ok {
		for _, bound := range []struct {
			name  string
			valid func(int) bool
		}{{"minimum", func(c int) bool { return c >= 0 }}, {"exclusiveMinimum", func(c int) bool { return c > 0 }}, {"maximum", func(c int) bool { return c <= 0 }}} {
			if limit, present := schemaNumber(node[bound.name]); present && !bound.valid(number.Cmp(limit)) {
				return fail("outside " + bound.name)
			}
		}
	} else if typeName == "integer" || typeName == "number" {
		return fail("invalid number")
	}
	return nil
}

var schemaAnnotations = map[string]bool{
	"$schema": true, "$id": true, "$defs": true, "title": true,
	"description": true, "default": true, "discriminator": true,
}

var schemaAssertions = map[string]bool{
	"$ref": true, "type": true, "const": true, "enum": true, "anyOf": true, "oneOf": true,
	"properties": true, "additionalProperties": true, "propertyNames": true, "required": true, "minProperties": true,
	"items": true, "minItems": true, "maxItems": true, "uniqueItems": true,
	"minLength": true, "maxLength": true, "pattern": true, "format": true,
	"minimum": true, "maximum": true, "exclusiveMinimum": true,
}

func auditSchemaKeywords(node Object, path string) error {
	fail := func(message string) error { return fmt.Errorf("%s: %s", path, message) }
	for key := range node {
		if !schemaAnnotations[key] && !schemaAssertions[key] {
			return fail("unsupported schema keyword " + key)
		}
	}
	if format, exists := node["format"]; exists && !hasString([]string{"uri", "date-time"}, Str(format)) {
		return fail("unsupported schema format")
	}
	if dialect, exists := node["$schema"]; exists && Str(dialect) != "https://json-schema.org/draft/2020-12/schema" {
		return fail("unsupported schema dialect")
	}
	if kind, exists := node["type"]; exists && !hasString([]string{"object", "array", "string", "integer", "number", "boolean", "null"}, Str(kind)) {
		return fail("unsupported schema type")
	}
	branch := ""
	for _, key := range []string{"$ref", "anyOf", "oneOf"} {
		if _, exists := node[key]; exists {
			if branch != "" {
				return fail("unsupported combined schema branches")
			}
			branch = key
		}
	}
	if branch != "" {
		for key := range node {
			if schemaAssertions[key] && key != branch {
				return fail("unsupported assertion beside " + branch)
			}
		}
	}
	for _, rule := range []struct {
		keys  []string
		types []string
	}{
		{[]string{"properties", "additionalProperties", "propertyNames", "required", "minProperties"}, []string{"object"}},
		{[]string{"items", "minItems", "maxItems", "uniqueItems"}, []string{"array"}},
		{[]string{"minLength", "maxLength", "pattern", "format"}, []string{"string"}},
		{[]string{"minimum", "maximum", "exclusiveMinimum"}, []string{"integer", "number"}},
	} {
		for _, key := range rule.keys {
			if _, exists := node[key]; exists && !hasString(rule.types, Str(node["type"])) {
				return fail("unsupported implicit type for " + key)
			}
		}
	}
	return nil
}

// ValidateSchemaDefinition is a fail-closed vocabulary and shape gate. A future
// canonical assertion cannot silently become an ignored annotation in Go.
// Unsupported combinations require implementing their semantics first.
func ValidateSchemaDefinition(document Object) error {
	var audit func(Object, string) error
	audit = func(node Object, path string) error {
		if node == nil {
			return fmt.Errorf("%s: schema object required", path)
		}
		if err := auditSchemaKeywords(node, path); err != nil {
			return err
		}
		if reference, exists := node["$ref"]; exists {
			text := Str(reference)
			if !strings.HasPrefix(text, "#/$defs/") || Map(Map(document["$defs"])[strings.TrimPrefix(text, "#/$defs/")]) == nil {
				return fmt.Errorf("%s: unknown local schema reference", path)
			}
		}
		for _, key := range []string{"$defs", "properties"} {
			if value, exists := node[key]; exists {
				children := Map(value)
				if children == nil {
					return fmt.Errorf("%s.%s: object required", path, key)
				}
				for name, child := range children {
					if err := audit(Map(child), path+"."+key+"."+name); err != nil {
						return err
					}
				}
			}
		}
		for _, key := range []string{"items", "propertyNames"} {
			if value, exists := node[key]; exists {
				if err := audit(Map(value), path+"."+key); err != nil {
					return err
				}
			}
		}
		if value, exists := node["additionalProperties"]; exists {
			if _, boolean := value.(bool); !boolean {
				if err := audit(Map(value), path+".additionalProperties"); err != nil {
					return err
				}
			}
		}
		for _, key := range []string{"anyOf", "oneOf"} {
			if value, exists := node[key]; exists {
				children := Slice(value)
				if len(children) == 0 {
					return fmt.Errorf("%s.%s: nonempty schema array required", path, key)
				}
				for index, child := range children {
					if err := audit(Map(child), fmt.Sprintf("%s.%s[%d]", path, key, index)); err != nil {
						return err
					}
				}
			}
		}
		if value, exists := node["required"]; exists {
			values := Slice(value)
			if values == nil {
				return fmt.Errorf("%s.required: array required", path)
			}
			for _, name := range values {
				if _, ok := name.(string); !ok {
					return fmt.Errorf("%s.required: property name required", path)
				}
			}
		}
		if value, exists := node["enum"]; exists && len(Slice(value)) == 0 {
			return fmt.Errorf("%s.enum: nonempty array required", path)
		}
		if value, exists := node["uniqueItems"]; exists {
			if _, ok := value.(bool); !ok {
				return fmt.Errorf("%s.uniqueItems: boolean required", path)
			}
		}
		for _, key := range []string{"minProperties", "minItems", "maxItems", "minLength", "maxLength"} {
			if value, exists := node[key]; exists {
				n, ok := Numeric(value)
				if !schemaInteger(value) || !ok || n < 0 {
					return fmt.Errorf("%s.%s: nonnegative integer required", path, key)
				}
			}
		}
		for _, key := range []string{"minimum", "maximum", "exclusiveMinimum"} {
			if value, exists := node[key]; exists {
				if _, ok := schemaNumber(value); !ok {
					return fmt.Errorf("%s.%s: numeric bound required", path, key)
				}
			}
		}
		if value, exists := node["pattern"]; exists {
			pattern, ok := value.(string)
			if !ok {
				return fmt.Errorf("%s.pattern: string required", path)
			}
			if _, err := compileSchemaPattern(pattern); err != nil {
				return fmt.Errorf("%s.pattern: unsupported expression: %w", path, err)
			}
		}
		return nil
	}
	return audit(document, "$")
}
