package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// EnvFeedbackDir optionally configures the local filesystem directory for storing
	// user-submitted feedback entries and sanitized screenshots (e.g. /var/lib/dokitool/feedback).
	// Empty (default) cleanly disables disk writes without blocking startup.
	EnvFeedbackDir = "DOKITOOL_FEEDBACK_DIR"

	// DefaultFeedbackRetention auto-prunes feedback entries and screenshots after 30 days.
	DefaultFeedbackRetention = 30 * 24 * time.Hour

	// DefaultFeedbackRetentionDays is the integer day count exposed in public/owner contracts.
	DefaultFeedbackRetentionDays = 30

	// DefaultFeedbackMaxItems bounds active non-expired feedback records on disk.
	DefaultFeedbackMaxItems = 500

	// DefaultFeedbackMaxTotalBytes bounds total disk usage (entries + screenshots) at 256 MiB.
	DefaultFeedbackMaxTotalBytes int64 = 256 << 20

	// DefaultFeedbackPruneInterval is the background retention cleanup cadence.
	DefaultFeedbackPruneInterval = 6 * time.Hour

	maxFeedbackEntryJSONBytes = 32 << 10
	staleTempFileAge          = time.Hour
)

var (
	feedbackIDRe = regexp.MustCompile(`^fb_[0-9]{14}_[a-f0-9]{12}$`)

	errFeedbackDisabled     = errors.New("feedback storage is disabled")
	errFeedbackCapacityFull = errors.New("feedback storage capacity reached")
	errFeedbackNotFound     = errors.New("feedback record not found")
	errFeedbackInventory    = errors.New("feedback file inventory unavailable")
	errFeedbackSymlink      = errors.New("feedback path must not be a symlink")
)

// FeedbackScreenshotMeta stores safe, redacted metadata for a sanitized screenshot.
type FeedbackScreenshotMeta struct {
	Ext       string `json:"ext"`
	MIMEType  string `json:"mime_type"`
	Width     int    `json:"width"`
	Height    int    `json:"height"`
	SizeBytes int64  `json:"size_bytes"`
	SHA256    string `json:"sha256"`
}

// FeedbackRecord is the on-disk and Owner API representation of one user feedback entry.
// It never stores client IP addresses, cookies, tokens, or local filesystem paths.
type FeedbackRecord struct {
	SchemaVersion int                     `json:"schema_version"`
	ID            string                  `json:"id"`
	CreatedAt     string                  `json:"created_at"`
	ExpiresAt     string                  `json:"expires_at"`
	Description   string                  `json:"description"`
	Contact       string                  `json:"contact,omitempty"`
	Locale        string                  `json:"locale,omitempty"`
	Page          string                  `json:"page,omitempty"`
	HasScreenshot bool                    `json:"has_screenshot"`
	Screenshot    *FeedbackScreenshotMeta `json:"screenshot,omitempty"`
}

// FeedbackSubmission is the validated input passed to FeedbackStore.Save.
type FeedbackSubmission struct {
	Description string
	Contact     string
	Locale      string
	Page        string
	Screenshot  *sanitizedFeedbackImage
}

// FeedbackInboxResponse is the Owner-only read-only payload for GET /api/monitor/feedback.
type FeedbackInboxResponse struct {
	Enabled        bool             `json:"enabled"`
	RetentionDays  int              `json:"retention_days"`
	Total          int              `json:"total"`
	WithScreenshot int              `json:"with_screenshot"`
	UsedBytes      int64            `json:"used_bytes"`
	MaxBytes       int64            `json:"max_bytes"`
	MaxItems       int              `json:"max_items"`
	Items          []FeedbackRecord `json:"items"`
}

// FeedbackStore manages bounded, atomic, symlink-safe local disk persistence for
// user feedback submissions with automatic 30-day expiry pruning.
type FeedbackStore struct {
	dir           string
	now           func() time.Time
	logf          func(string, ...any)
	retention     time.Duration
	retentionDays int
	maxItems      int
	maxBytes      int64

	mu sync.Mutex
}

// NewFeedbackStore constructs a local-disk feedback store for dir.
// An empty dir disables persistence cleanly without touching the filesystem.
func NewFeedbackStore(dir string, now func() time.Time, logf func(string, ...any)) *FeedbackStore {
	if now == nil {
		now = time.Now
	}
	return &FeedbackStore{
		dir:           strings.TrimSpace(dir),
		now:           now,
		logf:          logf,
		retention:     DefaultFeedbackRetention,
		retentionDays: DefaultFeedbackRetentionDays,
		maxItems:      DefaultFeedbackMaxItems,
		maxBytes:      DefaultFeedbackMaxTotalBytes,
	}
}

// Enabled reports whether a non-empty feedback storage directory is configured.
func (s *FeedbackStore) Enabled() bool {
	return s != nil && s.dir != ""
}

func (s *FeedbackStore) entriesDir() string {
	return filepath.Join(s.dir, "entries")
}

func (s *FeedbackStore) imagesDir() string {
	return filepath.Join(s.dir, "images")
}

func (s *FeedbackStore) disabledInboxResponse() FeedbackInboxResponse {
	maxItems := DefaultFeedbackMaxItems
	maxBytes := DefaultFeedbackMaxTotalBytes
	retDays := DefaultFeedbackRetentionDays
	if s != nil {
		if s.maxItems > 0 {
			maxItems = s.maxItems
		}
		if s.maxBytes > 0 {
			maxBytes = s.maxBytes
		}
		if s.retentionDays > 0 {
			retDays = s.retentionDays
		}
	}
	return FeedbackInboxResponse{
		Enabled:       false,
		RetentionDays: retDays,
		MaxBytes:      maxBytes,
		MaxItems:      maxItems,
		Items:         make([]FeedbackRecord, 0),
	}
}

func checkFeedbackDir(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return os.ErrNotExist
	}
	if err != nil {
		return errFeedbackInventory
	}
	if !info.IsDir() {
		return errFeedbackSymlink
	}
	return nil
}

func ensureSafeFeedbackDir(path string) error {
	if err := checkFeedbackDir(path); !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.MkdirAll(path, 0o700); err != nil {
		return errFeedbackInventory
	}
	return checkFeedbackDir(path)
}

func (s *FeedbackStore) ensureDirsLocked() error {
	if err := ensureSafeFeedbackDir(s.dir); err != nil {
		return err
	}
	if err := ensureSafeFeedbackDir(s.entriesDir()); err != nil {
		return err
	}
	if err := ensureSafeFeedbackDir(s.imagesDir()); err != nil {
		return err
	}
	return nil
}

func generateFeedbackID(now time.Time) (string, error) {
	var buf [6]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return fmt.Sprintf("fb_%s_%s", now.UTC().Format("20060102150405"), hex.EncodeToString(buf[:])), nil
}

func isValidFeedbackID(id string) bool {
	return feedbackIDRe.MatchString(id)
}

func isValidFeedbackScreenshotExt(ext string) bool {
	return ext == "jpg" || ext == "png" || ext == "webp"
}

func writeFileAtomic0600(dir, finalName string, data []byte) error {
	tmp, err := os.CreateTemp(dir, ".dokitool-fb-*.tmp")
	if err != nil {
		return errors.New("failed to create temporary feedback file")
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return errors.New("failed to chmod temporary feedback file")
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return errors.New("failed to write temporary feedback file")
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return errors.New("failed to sync temporary feedback file")
	}
	if err := tmp.Close(); err != nil {
		return errors.New("failed to close temporary feedback file")
	}
	if err := os.Rename(tmpPath, filepath.Join(dir, finalName)); err != nil {
		return errors.New("failed to commit feedback file")
	}
	cleanup = false
	return nil
}

func readBoundedRegularFile(path string, maxBytes int64) ([]byte, bool, error) {
	f, exists, err := openPatrolFileNoFollow(path)
	if err != nil || !exists {
		return nil, exists, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, true, errors.New("feedback file is not a regular file")
	}
	if info.Size() < 1 || info.Size() > maxBytes {
		return nil, true, errors.New("feedback file size out of bounds")
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, true, errors.New("failed to read feedback file")
	}
	if int64(len(raw)) > maxBytes {
		return nil, true, errors.New("feedback file size exceeds limit")
	}
	return raw, true, nil
}

func decodeFeedbackRecord(raw []byte, expectedID string) (FeedbackRecord, time.Time, bool) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var rec FeedbackRecord
	if err := dec.Decode(&rec); err != nil {
		return FeedbackRecord{}, time.Time{}, false
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return FeedbackRecord{}, time.Time{}, false
	}
	if rec.SchemaVersion != 1 || !isValidFeedbackID(rec.ID) {
		return FeedbackRecord{}, time.Time{}, false
	}
	if expectedID != "" && rec.ID != expectedID {
		return FeedbackRecord{}, time.Time{}, false
	}
	createdAt, err := time.Parse(time.RFC3339, rec.CreatedAt)
	if err != nil {
		return FeedbackRecord{}, time.Time{}, false
	}
	if rec.HasScreenshot {
		if rec.Screenshot == nil || !isValidFeedbackScreenshotExt(rec.Screenshot.Ext) {
			return FeedbackRecord{}, time.Time{}, false
		}
	} else {
		rec.Screenshot = nil
	}
	return rec, createdAt.UTC(), true
}

func (s *FeedbackStore) isExpired(createdAt, now time.Time) bool {
	if s.retention <= 0 {
		return false
	}
	return now.UTC().Sub(createdAt.UTC()) > s.retention
}

type scannedFeedbackEntry struct {
	record    FeedbackRecord
	createdAt time.Time
}

type feedbackScan struct {
	active         []scannedFeedbackEntry
	usedBytes      int64
	unverified     int
	deleteFailures int
}

func (scan *feedbackScan) warning() error {
	if scan.unverified == 0 && scan.deleteFailures == 0 {
		return nil
	}
	return fmt.Errorf("feedback cleanup incomplete: unverified=%d delete_failures=%d", scan.unverified, scan.deleteFailures)
}

func (s *FeedbackStore) logCleanup(err error) {
	if err != nil && s.logf != nil {
		s.logf("dokitool: %v", err)
	}
}

func (scan *feedbackScan) remove(path string) bool {
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		scan.deleteFailures++
		return false
	}
	return true
}

// Charge the post-sweep logical file size, including failed deletions. Never
// use the screenshot byte count claimed by a JSON record for admission.
func (scan *feedbackScan) account(dir string, info os.FileInfo, discard bool) {
	if !info.Mode().IsRegular() || (discard && scan.remove(filepath.Join(dir, info.Name()))) {
		return
	}
	scan.usedBytes += info.Size()
}

func feedbackTemp(name string) bool {
	return strings.HasPrefix(name, ".dokitool-fb-") && strings.HasSuffix(name, ".tmp")
}

// Establish both inventories before removing anything. A partial directory
// listing or an unknown file size cannot justify deletion or new admission.
func feedbackInventory(dir string, images bool) ([]os.FileInfo, error) {
	if err := checkFeedbackDir(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, err
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		return nil, errFeedbackInventory
	}
	// A present, empty directory is different from a missing directory.
	out := make([]os.FileInfo, 0, len(files))
	for _, file := range files {
		name := file.Name()
		if !feedbackTemp(name) {
			id, ext, ok := strings.Cut(name, ".")
			if !ok || !isValidFeedbackID(id) || (images && !isValidFeedbackScreenshotExt(ext)) || (!images && ext != "json") {
				continue
			}
		}
		info, err := file.Info()
		if err != nil {
			return nil, errFeedbackInventory
		}
		out = append(out, info)
	}
	return out, nil
}

func (s *FeedbackStore) pruneAndScanLocked(now time.Time) (feedbackScan, error) {
	var scan feedbackScan
	if err := checkFeedbackDir(s.dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return scan, nil
		}
		return scan, err
	}
	entries, err := feedbackInventory(s.entriesDir(), false)
	if err != nil {
		return scan, err
	}
	images, err := feedbackInventory(s.imagesDir(), true)
	if err != nil {
		return scan, err
	}
	if entries == nil {
		for _, info := range images {
			if !feedbackTemp(info.Name()) && info.Mode().IsRegular() {
				return scan, errFeedbackInventory
			}
		}
	}
	// An unreadable or malformed entry is unknown, not proof of an orphan.
	// Keep all managed image extensions for its ID until we can verify it.
	unknown := make(map[string]bool)
	expected := make(map[string]int)
	for _, info := range entries {
		name := info.Name()
		if feedbackTemp(name) {
			scan.account(s.entriesDir(), info, now.Sub(info.ModTime()) > staleTempFileAge)
			continue
		}
		id, _, _ := strings.Cut(name, ".")
		raw, exists, readErr := readBoundedRegularFile(filepath.Join(s.entriesDir(), name), maxFeedbackEntryJSONBytes)
		rec, createdAt, ok := decodeFeedbackRecord(raw, id)
		if readErr != nil || !exists || !ok {
			unknown[id] = true
			scan.unverified++
			scan.account(s.entriesDir(), info, false)
			continue
		}
		expired := s.isExpired(createdAt, now)
		scan.account(s.entriesDir(), info, expired)
		if expired {
			continue
		}
		if rec.HasScreenshot {
			expected[id+"."+rec.Screenshot.Ext] = len(scan.active)
			rec.HasScreenshot = false
		}
		scan.active = append(scan.active, scannedFeedbackEntry{record: rec, createdAt: createdAt})
	}

	for _, info := range images {
		name := info.Name()
		if feedbackTemp(name) {
			scan.account(s.imagesDir(), info, now.Sub(info.ModTime()) > staleTempFileAge)
			continue
		}
		id, _, _ := strings.Cut(name, ".")
		idx, wanted := expected[name]
		if wanted && info.Mode().IsRegular() {
			scan.active[idx].record.HasScreenshot = true
		}
		scan.account(s.imagesDir(), info, !wanted && !unknown[id])
	}
	for i := range scan.active {
		if !scan.active[i].record.HasScreenshot {
			scan.active[i].record.Screenshot = nil
		}
	}
	sort.Slice(scan.active, func(i, j int) bool {
		a, b := scan.active[i], scan.active[j]
		if !a.createdAt.Equal(b.createdAt) {
			return a.createdAt.After(b.createdAt)
		}
		return a.record.ID > b.record.ID
	})
	return scan, nil
}

// PruneExpired runs an immediate retention sweep (used on startup, periodic ticker, and tests).
func (s *FeedbackStore) PruneExpired() error {
	if !s.Enabled() {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	scan, err := s.pruneAndScanLocked(s.now().UTC())
	if err != nil {
		return err
	}
	return scan.warning()
}

// StartPeriodicCleanup runs an initial non-blocking startup prune and schedules periodic
// 30-day retention sweeps until ctx is canceled or stop() is called.
func (s *FeedbackStore) StartPeriodicCleanup(ctx context.Context, interval time.Duration) func() {
	if !s.Enabled() {
		return func() {}
	}
	if interval <= 0 {
		interval = DefaultFeedbackPruneInterval
	}
	if err := s.PruneExpired(); err != nil && s.logf != nil {
		s.logf("dokitool: initial feedback cleanup warning: %v", err)
	}
	ticker := time.NewTicker(interval)
	stopCh := make(chan struct{})
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-stopCh:
				return
			case <-ticker.C:
				if err := s.PruneExpired(); err != nil && s.logf != nil {
					s.logf("dokitool: periodic feedback cleanup warning: %v", err)
				}
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			close(stopCh)
			<-doneCh
		})
	}
}

// Save atomically persists a validated feedback submission and optional sanitized screenshot,
// enforcing 30-day retention pruning and fail-closed item/byte capacity limits.
func (s *FeedbackStore) Save(sub FeedbackSubmission) (FeedbackRecord, error) {
	if !s.Enabled() {
		return FeedbackRecord{}, errFeedbackDisabled
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now().UTC()
	scan, err := s.pruneAndScanLocked(now)
	if err != nil {
		s.logCleanup(err)
		return FeedbackRecord{}, err
	}
	s.logCleanup(scan.warning())

	id, err := generateFeedbackID(now)
	if err != nil {
		return FeedbackRecord{}, errors.New("failed to generate feedback id")
	}

	rec := FeedbackRecord{
		SchemaVersion: 1,
		ID:            id,
		CreatedAt:     now.Format(time.RFC3339),
		ExpiresAt:     now.Add(s.retention).Format(time.RFC3339),
		Description:   sub.Description,
		Contact:       sub.Contact,
		Locale:        sub.Locale,
		Page:          sub.Page,
		HasScreenshot: sub.Screenshot != nil,
	}
	var imgBytes int64
	if sub.Screenshot != nil {
		imgBytes = int64(len(sub.Screenshot.Data))
		rec.Screenshot = &FeedbackScreenshotMeta{
			Ext:       sub.Screenshot.Ext,
			MIMEType:  sub.Screenshot.MIMEType,
			Width:     sub.Screenshot.Width,
			Height:    sub.Screenshot.Height,
			SizeBytes: imgBytes,
			SHA256:    sub.Screenshot.SHA256,
		}
	}

	encoded, err := json.Marshal(rec)
	if err != nil {
		return FeedbackRecord{}, errors.New("failed to encode feedback record")
	}
	neededBytes := int64(len(encoded)) + imgBytes
	if (s.maxItems > 0 && len(scan.active)+scan.unverified >= s.maxItems) || (s.maxBytes > 0 && neededBytes > s.maxBytes-scan.usedBytes) {
		return FeedbackRecord{}, errFeedbackCapacityFull
	}
	if err := s.ensureDirsLocked(); err != nil {
		return FeedbackRecord{}, err
	}

	var committedImagePath string
	if sub.Screenshot != nil {
		imgName := rec.ID + "." + sub.Screenshot.Ext
		if err := writeFileAtomic0600(s.imagesDir(), imgName, sub.Screenshot.Data); err != nil {
			return FeedbackRecord{}, err
		}
		committedImagePath = filepath.Join(s.imagesDir(), imgName)
	}
	if err := writeFileAtomic0600(s.entriesDir(), rec.ID+".json", encoded); err != nil {
		if committedImagePath != "" {
			scan.remove(committedImagePath)
			s.logCleanup(scan.warning())
		}
		return FeedbackRecord{}, err
	}
	return rec, nil
}

// List prunes expired entries and returns the latest non-expired feedback records
// for the Owner read-only /monitor inbox.
func (s *FeedbackStore) List(limit int) (FeedbackInboxResponse, error) {
	if !s.Enabled() {
		return s.disabledInboxResponse(), nil
	}
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	scan, err := s.pruneAndScanLocked(s.now().UTC())
	if err != nil {
		s.logCleanup(err)
		return FeedbackInboxResponse{}, err
	}
	s.logCleanup(scan.warning())
	active := scan.active
	withScreenshot := 0
	for _, item := range active {
		if item.record.HasScreenshot {
			withScreenshot++
		}
	}

	outLen := len(active)
	if outLen > limit {
		outLen = limit
	}
	items := make([]FeedbackRecord, outLen)
	for i := 0; i < outLen; i++ {
		items[i] = active[i].record
	}

	return FeedbackInboxResponse{
		Enabled:        true,
		RetentionDays:  s.retentionDays,
		Total:          len(active),
		WithScreenshot: withScreenshot,
		UsedBytes:      scan.usedBytes,
		MaxBytes:       s.maxBytes,
		MaxItems:       s.maxItems,
		Items:          items,
	}, nil
}

// ReadScreenshot returns the sanitized screenshot bytes, MIME type, and file extension
// for a non-expired feedback ID, rejecting symlinks and expired entries fail-closed.
func (s *FeedbackStore) ReadScreenshot(id string) ([]byte, string, string, error) {
	if !s.Enabled() {
		return nil, "", "", errFeedbackDisabled
	}
	if !isValidFeedbackID(id) {
		return nil, "", "", errFeedbackNotFound
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	for _, dir := range []string{s.dir, s.entriesDir(), s.imagesDir()} {
		if err := checkFeedbackDir(dir); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, "", "", errFeedbackNotFound
		}
	}

	entryPath := filepath.Join(s.entriesDir(), id+".json")
	rawEntry, exists, err := readBoundedRegularFile(entryPath, maxFeedbackEntryJSONBytes)
	if err != nil || !exists {
		return nil, "", "", errFeedbackNotFound
	}
	rec, createdAt, ok := decodeFeedbackRecord(rawEntry, id)
	if !ok {
		return nil, "", "", errFeedbackNotFound
	}
	if s.isExpired(createdAt, s.now().UTC()) {
		var scan feedbackScan
		scan.remove(entryPath)
		if rec.HasScreenshot {
			scan.remove(filepath.Join(s.imagesDir(), id+"."+rec.Screenshot.Ext))
		}
		s.logCleanup(scan.warning())
		return nil, "", "", errFeedbackNotFound
	}
	if !rec.HasScreenshot || rec.Screenshot == nil || !isValidFeedbackScreenshotExt(rec.Screenshot.Ext) {
		return nil, "", "", errFeedbackNotFound
	}

	imgPath := filepath.Join(s.imagesDir(), id+"."+rec.Screenshot.Ext)
	imgBytes, imgExists, imgErr := readBoundedRegularFile(imgPath, MaxFeedbackScreenshotBytes)
	if imgErr != nil || !imgExists {
		return nil, "", "", errFeedbackNotFound
	}

	mimeType := "image/jpeg"
	switch rec.Screenshot.Ext {
	case "png":
		mimeType = "image/png"
	case "webp":
		mimeType = "image/webp"
	}
	return imgBytes, mimeType, rec.Screenshot.Ext, nil
}
