package api

import (
	"encoding/json"
	"testing"

	"github.com/Brilliant666/DokiTool-Go/backend/config"
)

type ssotPlatformConfigEntry struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func loadSSOTPlatforms(t *testing.T) []ssotPlatformConfigEntry {
	t.Helper()
	var entries []ssotPlatformConfigEntry
	if err := json.Unmarshal(config.Platforms(), &entries); err != nil {
		t.Fatalf("unmarshal backend/config/platforms.json: %v", err)
	}
	if len(entries) == 0 {
		t.Fatalf("backend/config/platforms.json must not be empty")
	}
	return entries
}

func TestAPIPlatformTablesMatchPlatformsJSONSSOT(t *testing.T) {
	entries := loadSSOTPlatforms(t)
	ssotByID := make(map[string]ssotPlatformConfigEntry, len(entries))
	for _, entry := range entries {
		if entry.ID == "" {
			t.Fatalf("empty platform id in platforms.json")
		}
		if _, dup := ssotByID[entry.ID]; dup {
			t.Fatalf("duplicate platform id %q in platforms.json", entry.ID)
		}
		ssotByID[entry.ID] = entry
	}

	// 1. stats.go: knownPlatforms + numCorePlatforms + corePlatformIndex
	if numCorePlatforms != len(entries) {
		t.Fatalf("stats.go numCorePlatforms=%d != platforms.json count=%d", numCorePlatforms, len(entries))
	}
	if platformUnknownIdx != numCorePlatforms || numPlatforms != numCorePlatforms+1 {
		t.Fatalf("stats.go index constants inconsistent: numCore=%d unknownIdx=%d numPlatforms=%d", numCorePlatforms, platformUnknownIdx, numPlatforms)
	}
	if knownPlatforms[platformUnknownIdx] != PlatformUnknown {
		t.Fatalf("knownPlatforms[%d]=%q, want %q", platformUnknownIdx, knownPlatforms[platformUnknownIdx], PlatformUnknown)
	}
	seenStats := make(map[string]bool, numCorePlatforms)
	for i := 0; i < numCorePlatforms; i++ {
		pid := knownPlatforms[i]
		if _, ok := ssotByID[pid]; !ok {
			t.Errorf("stats.go knownPlatforms[%d]=%q is not in platforms.json", i, pid)
		}
		if seenStats[pid] {
			t.Errorf("stats.go knownPlatforms contains duplicate %q", pid)
		}
		seenStats[pid] = true
		if gotIdx := corePlatformIndex(pid); gotIdx != i {
			t.Errorf("stats.go corePlatformIndex(%q)=%d, want %d", pid, gotIdx, i)
		}
	}
	for pid := range ssotByID {
		if !seenStats[pid] {
			t.Errorf("platforms.json platform %q missing from stats.go knownPlatforms", pid)
		}
	}
	for _, nonCore := range []string{"", PlatformUnknown, PlatformGeneric, "vimeo", "nonexistent"} {
		if got := corePlatformIndex(nonCore); got != -1 {
			t.Errorf("stats.go corePlatformIndex(%q)=%d, want -1", nonCore, got)
		}
	}

	// 2. apikeys.go: allowedKeyPlatforms (all core platforms + PlatformGeneric)
	wantKeyCount := len(ssotByID) + 1
	if len(allowedKeyPlatforms) != wantKeyCount {
		t.Errorf("apikeys.go allowedKeyPlatforms len=%d, want %d", len(allowedKeyPlatforms), wantKeyCount)
	}
	if _, ok := allowedKeyPlatforms[PlatformGeneric]; !ok {
		t.Errorf("apikeys.go allowedKeyPlatforms missing %q", PlatformGeneric)
	}
	for pid := range ssotByID {
		if _, ok := allowedKeyPlatforms[pid]; !ok {
			t.Errorf("platforms.json platform %q missing from apikeys.go allowedKeyPlatforms", pid)
		}
	}
	for pid := range allowedKeyPlatforms {
		if pid == PlatformGeneric {
			continue
		}
		if _, ok := ssotByID[pid]; !ok {
			t.Errorf("apikeys.go allowedKeyPlatforms contains unknown platform %q", pid)
		}
	}

	// 3. circuit_breaker.go: platformChineseNames (keys and display names match platforms.json + PlatformGeneric)
	if len(platformChineseNames) != wantKeyCount {
		t.Errorf("circuit_breaker.go platformChineseNames len=%d, want %d", len(platformChineseNames), wantKeyCount)
	}
	if name, ok := platformChineseNames[PlatformGeneric]; !ok || name == "" {
		t.Errorf("circuit_breaker.go platformChineseNames missing non-empty entry for %q", PlatformGeneric)
	}
	for pid, entry := range ssotByID {
		gotName, ok := platformChineseNames[pid]
		if !ok {
			t.Errorf("platforms.json platform %q missing from circuit_breaker.go platformChineseNames", pid)
			continue
		}
		if gotName != entry.Name {
			t.Errorf("circuit_breaker.go platformChineseNames[%q]=%q, want %q from platforms.json", pid, gotName, entry.Name)
		}
	}
	for pid := range platformChineseNames {
		if pid == PlatformGeneric {
			continue
		}
		if _, ok := ssotByID[pid]; !ok {
			t.Errorf("circuit_breaker.go platformChineseNames contains unknown platform %q", pid)
		}
	}
}
