package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func feedbackMode(t *testing.T, path string, mode os.FileMode) func() {
	t.Helper()
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, mode); err != nil {
		t.Fatal(err)
	}
	restore := func() {
		if err := os.Chmod(path, info.Mode().Perm()); err != nil && !errors.Is(err, os.ErrNotExist) {
			t.Error(err)
		}
	}
	t.Cleanup(restore)
	return restore
}

func requireFeedbackPermissionDenied(t *testing.T, err error) {
	t.Helper()
	if err == nil {
		t.Skip("test requires unprivileged filesystem permission enforcement")
	}
	if !errors.Is(err, os.ErrPermission) {
		t.Fatalf("expected permission denial, got %v", err)
	}
}

func saveFeedbackFixture(t *testing.T, store *FeedbackStore) (FeedbackRecord, []byte, []byte) {
	t.Helper()
	image := mustSanitizeTestImage(t, makeTestPNGWithMetadata(t, 20, 20, "fixture metadata"))
	rec, err := store.Save(FeedbackSubmission{Description: "synthetic probe", Screenshot: image})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(store.entriesDir(), rec.ID+".json"))
	if err != nil {
		t.Fatal(err)
	}
	return rec, raw, image.Data
}

func TestFeedbackUncertainMetadataProtectsAttachment(t *testing.T) {
	for _, fault := range []string{
		"unreadable", "malformed", "missing-flag", "null-flag", "false-flag",
		"null-metadata", "wrong-ext", "mismatched-file", "missing-digest",
	} {
		for _, first := range []string{"list", "save", "prune", "read", "startup"} {
			t.Run(fault+"/"+first, func(t *testing.T) {
				store := NewFeedbackStore(t.TempDir(), nil, nil)
				rec, raw, image := saveFeedbackFixture(t, store)
				meta := filepath.Join(store.entriesDir(), rec.ID+".json")
				orphan := filepath.Join(store.imagesDir(), "fb_20260101000000_111111111111.png")
				if err := os.WriteFile(orphan, image, 0600); err != nil {
					t.Fatal(err)
				}
				store.maxItems = 1
				size := len(raw)
				var restore func()
				if fault == "unreadable" {
					restore = feedbackMode(t, meta, 0)
					_, err := os.ReadFile(meta)
					requireFeedbackPermissionDenied(t, err)
				} else {
					damaged := []byte("{")
					if fault != "malformed" {
						var fields map[string]any
						if err := json.Unmarshal(raw, &fields); err != nil {
							t.Fatal(err)
						}
						switch fault {
						case "missing-flag":
							delete(fields, "has_screenshot")
						case "null-flag":
							fields["has_screenshot"] = nil
						case "false-flag":
							fields["has_screenshot"] = false
						case "null-metadata":
							fields["has_screenshot"] = false
							fields["screenshot"] = nil
						case "wrong-ext":
							fields["screenshot"].(map[string]any)["ext"] = "jpg"
						case "mismatched-file":
							img := fields["screenshot"].(map[string]any)
							img["ext"], img["mime_type"] = "jpg", "image/jpeg"
						case "missing-digest":
							delete(fields["screenshot"].(map[string]any), "sha256")
						}
						var err error
						damaged, err = json.Marshal(fields)
						if err != nil {
							t.Fatal(err)
						}
					}
					if err := os.WriteFile(meta, damaged, 0600); err != nil {
						t.Fatal(err)
					}
					size = len(damaged)
					restore = func() {
						if err := os.WriteFile(meta, raw, 0600); err != nil {
							t.Fatal(err)
						}
					}
				}
				switch first {
				case "startup":
					stop := store.StartPeriodicCleanup(t.Context(), time.Hour)
					stop()
				case "list":
					if _, err := store.List(10); err != nil {
						t.Fatal(err)
					}
				case "save":
					if _, err := store.Save(FeedbackSubmission{Description: "valid"}); !errors.Is(err, errFeedbackCapacityFull) {
						t.Errorf("uncertain item did not reserve its slot: %v", err)
					}
				case "prune":
					if err := store.PruneExpired(); err == nil {
						t.Error("unverified metadata went unreported")
					}
				case "read":
					if _, _, _, err := store.ReadScreenshot(rec.ID); !errors.Is(err, errFeedbackNotFound) {
						t.Errorf("unverified metadata returned screenshot: %v", err)
					}
				}
				onDisk, err := os.ReadFile(filepath.Join(store.imagesDir(), rec.ID+".png"))
				if err != nil || !bytes.Equal(image, onDisk) {
					t.Errorf("%s removed or changed the unverified attachment: %v", first, err)
				}
				inbox, err := store.List(10)
				if err != nil || inbox.Total != 0 || len(inbox.Items) != 0 || inbox.UsedBytes != int64(size+len(image)) {
					t.Errorf("hidden item accounting: total=%d bytes=%d err=%v", inbox.Total, inbox.UsedBytes, err)
				}
				if _, err := os.Stat(orphan); !errors.Is(err, os.ErrNotExist) {
					t.Error("unrelated orphan retained")
				}
				restore()
				got, _, _, err := store.ReadScreenshot(rec.ID)
				if err != nil || !bytes.Equal(got, image) {
					t.Fatalf("screenshot lost after recovery: %v", err)
				}
				inbox, err = store.List(10)
				if err != nil || inbox.Total != 1 || inbox.WithScreenshot != 1 || inbox.UsedBytes != int64(len(raw)+len(image)) {
					t.Fatalf("restored accounting: total=%d bytes=%d err=%v", inbox.Total, inbox.UsedBytes, err)
				}
			})
		}
	}
}

func TestFeedbackMismatchedFileDoesNotExtendVerifiedRetention(t *testing.T) {
	now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	store := NewFeedbackStore(t.TempDir(), func() time.Time { return now }, nil)
	rec, _, _ := saveFeedbackFixture(t, store)
	if err := os.Rename(filepath.Join(store.imagesDir(), rec.ID+".png"), filepath.Join(store.imagesDir(), rec.ID+".jpg")); err != nil {
		t.Fatal(err)
	}
	now = now.Add(DefaultFeedbackRetention)
	if err := store.PruneExpired(); err == nil {
		t.Fatal("expected conflicting file to be protected at the retention boundary")
	}
	now = now.Add(time.Second)
	if err := store.PruneExpired(); err != nil {
		t.Fatal(err)
	}
	if inbox, err := store.List(10); err != nil || inbox.Total != 0 || inbox.UsedBytes != 0 {
		t.Fatalf("expired file still retained: bytes=%d err=%v", inbox.UsedBytes, err)
	}
}

func TestFeedbackMissingEntryDirectoryDoesNotProveOrphan(t *testing.T) {
	store := NewFeedbackStore(t.TempDir(), nil, nil)
	rec, _, image := saveFeedbackFixture(t, store)
	offline := filepath.Join(store.dir, "offline")
	if err := os.Rename(store.entriesDir(), offline); err != nil {
		t.Fatal(err)
	}
	if _, err := store.List(10); err == nil {
		t.Error("reported a complete inventory without an entry directory")
	}
	if err := store.PruneExpired(); err == nil {
		t.Error("cleanup missed absent entry directory")
	}
	if _, err := store.Save(FeedbackSubmission{Description: "valid"}); err == nil {
		t.Error("recreated missing inventory over existing images")
	}
	if err := os.Rename(offline, store.entriesDir()); err != nil {
		t.Fatal(err)
	}
	got, _, _, err := store.ReadScreenshot(rec.ID)
	if err != nil || !bytes.Equal(got, image) {
		t.Fatalf("lost screenshot while metadata directory was offline: %v", err)
	}
}

func TestFeedbackPartialInitializationWithOnlyStaleTemp(t *testing.T) {
	store := NewFeedbackStore(t.TempDir(), func() time.Time {
		return time.Now().Add(staleTempFileAge + time.Minute)
	}, nil)
	if err := os.Mkdir(store.imagesDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	tmp := filepath.Join(store.imagesDir(), ".dokitool-fb-fixture.tmp")
	if err := os.WriteFile(tmp, []byte("abandoned"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Save(FeedbackSubmission{Description: "valid"}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(tmp); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("stale temporary file retained: %v", err)
	}
}

func TestFeedbackExpiredPartialRemovalAndRetry(t *testing.T) {
	for _, blocked := range []string{"entries", "images", "both"} {
		t.Run(blocked, func(t *testing.T) {
			now := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
			var mu sync.Mutex
			_, handler, store, tokens := newTestFeedbackServer(t, t.TempDir(), &now, &mu)
			var logs strings.Builder
			store.logf = func(format string, args ...any) { fmt.Fprintf(&logs, format, args...) }
			rec, raw, img := saveFeedbackFixture(t, store)
			now = now.Add(DefaultFeedbackRetention)
			if _, _, _, err := store.ReadScreenshot(rec.ID); err != nil {
				t.Fatalf("exact retention boundary: %v", err)
			}
			now = now.Add(time.Second)
			var restores []func()
			var residue int64
			for _, d := range []struct {
				name string
				size int
			}{{"entries", len(raw)}, {"images", len(img)}} {
				if blocked != d.name && blocked != "both" {
					continue
				}
				path := filepath.Join(store.dir, d.name)
				restores = append(restores, feedbackMode(t, path, 0500))
				probe, err := os.CreateTemp(path, "denial-*")
				if err == nil {
					probe.Close()
					os.Remove(probe.Name())
				}
				requireFeedbackPermissionDenied(t, err)
				residue += int64(d.size)
			}
			req := httptest.NewRequest(http.MethodGet, "/api/monitor/feedback/screenshot?schema_version=1.0&id="+rec.ID, nil)
			req.Header.Set("Authorization", "Bearer "+tokens["owner"])
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, req)
			if w.Code != http.StatusNotFound {
				t.Fatalf("expired image returned HTTP %d", w.Code)
			}
			if logs.Len() == 0 {
				t.Error("failed cleanup during GET was silent")
			}
			logs.Reset()
			inbox, err := store.List(10)
			if err != nil || inbox.Total != 0 || inbox.WithScreenshot != 0 || len(inbox.Items) != 0 || inbox.UsedBytes != residue {
				t.Errorf("expired visibility or accounting: total=%d bytes=%d want=%d err=%v", inbox.Total, inbox.UsedBytes, residue, err)
			}
			if logs.Len() == 0 {
				t.Error("failed sweep during List was silent")
			}
			pruneErr := store.PruneExpired()
			if pruneErr == nil {
				t.Error("prune did not report deletion failure")
			}
			for _, secret := range []string{store.dir, rec.ID, rec.Description, rec.Screenshot.SHA256} {
				if strings.Contains(logs.String()+fmt.Sprint(pruneErr), secret) {
					t.Fatal("cleanup revealed private data")
				}
			}
			store.maxBytes = 200
			if _, err := store.Save(FeedbackSubmission{Description: "valid"}); !errors.Is(err, errFeedbackCapacityFull) {
				t.Errorf("unreclaimed bytes were not charged: %v", err)
			}
			for _, restore := range restores {
				restore()
			}
			for i := 0; i < 2; i++ {
				if err := store.PruneExpired(); err != nil {
					t.Fatal(err)
				}
			}
			for _, dir := range []string{store.entriesDir(), store.imagesDir()} {
				files, err := os.ReadDir(dir)
				if err != nil || len(files) != 0 {
					t.Fatalf("residual files after retry: %d, %v", len(files), err)
				}
			}
			if _, err := store.Save(FeedbackSubmission{Description: "valid"}); err != nil {
				t.Fatalf("quota not reclaimed: %v", err)
			}
		})
	}
}

func TestFeedbackUnknownCapacityAndManagedTemporaryFiles(t *testing.T) {
	for _, fault := range []string{"images", "entries", "fresh-temp", "stale-temp"} {
		t.Run(fault, func(t *testing.T) {
			now := time.Now().UTC()
			store := NewFeedbackStore(t.TempDir(), func() time.Time { return now }, nil)
			rec, raw, image := saveFeedbackFixture(t, store)
			var restore func()
			switch fault {
			case "images":
				restore = feedbackMode(t, store.imagesDir(), 0300)
				_, err := os.ReadDir(store.imagesDir())
				requireFeedbackPermissionDenied(t, err)
			case "entries":
				restore = feedbackMode(t, store.entriesDir(), 0400)
				_, err := os.Lstat(filepath.Join(store.entriesDir(), rec.ID+".json"))
				requireFeedbackPermissionDenied(t, err)
			default:
				for _, dir := range []string{store.entriesDir(), store.imagesDir()} {
					if err := os.WriteFile(filepath.Join(dir, ".dokitool-fb-fixture.tmp"), make([]byte, 140), 0600); err != nil {
						t.Fatal(err)
					}
				}
				if fault == "stale-temp" {
					now = now.Add(staleTempFileAge + time.Minute)
				}
				inbox, err := store.List(10)
				want := int64(len(raw) + len(image))
				if fault == "fresh-temp" {
					want += 280
				}
				if err != nil || inbox.UsedBytes != want {
					t.Fatalf("temp bytes=%d want=%d err=%v", inbox.UsedBytes, want, err)
				}
				store.maxBytes = int64(len(raw) + len(image) + 250)
			}
			_, err := store.Save(FeedbackSubmission{Description: "valid"})
			if fault == "stale-temp" {
				if err != nil {
					t.Fatal(err)
				}
			} else if err == nil {
				t.Error("admitted into unknown or full inventory")
			}
			if restore != nil {
				restore()
			}
			got, _, _, err := store.ReadScreenshot(rec.ID)
			if err != nil || !bytes.Equal(got, image) {
				t.Fatalf("attachment changed: %v", err)
			}
		})
	}
}
