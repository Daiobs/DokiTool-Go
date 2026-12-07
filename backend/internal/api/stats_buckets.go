package api

import (
	"strings"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/shresolver"
)

// shanghaiZone is a fixed UTC+8 location with zero host tzdata dependency.
var shanghaiZone = time.FixedZone("Asia/Shanghai", int(shanghaiOffsetSeconds))

func floorDiv(a, b int64) int64 {
	q := a / b
	if a%b < 0 {
		q--
	}
	return q
}

func shanghaiDayID(t time.Time) int64 {
	return floorDiv(t.Unix()+shanghaiOffsetSeconds, 86400)
}

func formatShanghaiDayID(dayID int64) string {
	return time.Unix(dayID*86400, 0).UTC().Format("2006-01-02")
}

func shanghaiHourID(t time.Time) int64 {
	return floorDiv(t.Unix(), 3600)
}

func formatShanghaiHourID(hourID int64) string {
	return time.Unix(hourID*3600, 0).In(shanghaiZone).Format(time.RFC3339)
}

func dailySlotIndex(dayID int64) int {
	mod := dayID % DailyStatsWindowDays
	if mod < 0 {
		mod += DailyStatsWindowDays
	}
	return int(mod)
}

func hourlySlotIndex(hourID int64) int {
	mod := hourID % HourlyStatsWindowHours
	if mod < 0 {
		mod += HourlyStatsWindowHours
	}
	return int(mod)
}

type dailyPlatformRecord struct {
	byCode                     [numOutcomeCodes]uint64
	syntheticByCode            [numOutcomeCodes]uint64
	admissionRateLimited       uint64
	upstreamRateLimited        uint64
	egressRestricted           uint64
	egressProxiedBlocked       uint64
	contentBoundaryBlocked     uint64
	securityRejectedBlocked    uint64
	negativeCacheBlocked       uint64
	negativeCacheUnavailable   uint64
	platformDisabled           uint64
	contentBoundaryUnavailable uint64
	cacheHits                  uint64
	latencyBins                [11]uint64
	maxMS                      uint64
	coldOK                     uint64
	coldLatencyBins            [11]uint64
	coldMaxMS                  uint64
}

func clampAttributionPair(a, b, capTotal uint64) (uint64, uint64) {
	if a > capTotal {
		a = capTotal
	}
	rem := capTotal - a
	if b > rem {
		b = rem
	}
	return a, b
}

func clampAttributionFive(a, b, c, d, e, capTotal uint64) (uint64, uint64, uint64, uint64, uint64) {
	rem := capTotal
	clampOne := func(v uint64) uint64 {
		if v > rem {
			v = rem
		}
		rem -= v
		return v
	}
	return clampOne(a), clampOne(b), clampOne(c), clampOne(d), clampOne(e)
}

func (r *dailyPlatformRecord) snapshot() (DailyPlatformStats, bool) {
	if r == nil {
		return DailyPlatformStats{}, false
	}
	var total uint64
	byCode := make(map[string]uint64, 4)
	var synTotal uint64
	var synByCode map[string]uint64
	for c := 0; c < numOutcomeCodes; c++ {
		if n := r.byCode[c]; n > 0 {
			total += n
			byCode[knownOutcomeCodes[c]] = n
		}
		if sn := r.syntheticByCode[c]; sn > 0 {
			if sn > r.byCode[c] {
				sn = r.byCode[c]
			}
			if sn > 0 {
				if synByCode == nil {
					synByCode = make(map[string]uint64, 2)
				}
				synTotal += sn
				synByCode[knownOutcomeCodes[c]] = sn
			}
		}
	}
	if total == 0 {
		return DailyPlatformStats{}, false
	}
	okCount := r.byCode[outcomeOKIdx]
	synOK := r.syntheticByCode[outcomeOKIdx]
	if synOK > okCount {
		synOK = okCount
	}
	if synOK > synTotal {
		synOK = synTotal
	}
	adm429, up429 := clampAttributionPair(r.admissionRateLimited, r.upstreamRateLimited, r.byCode[outcomeRateLimitedIdx])
	egressRestr, egressProxied, cbBlocked, secBlocked, negBlocked := clampAttributionFive(
		r.egressRestricted,
		r.egressProxiedBlocked,
		r.contentBoundaryBlocked,
		r.securityRejectedBlocked,
		r.negativeCacheBlocked,
		r.byCode[outcomeUpstreamBlockedIdx],
	)
	negUnavail := r.negativeCacheUnavailable
	if negUnavail > r.byCode[outcomeContentUnavailableIdx] {
		negUnavail = r.byCode[outcomeContentUnavailableIdx]
	}
	platDisabled, cbUnavailable := clampAttributionPair(
		r.platformDisabled,
		r.contentBoundaryUnavailable,
		r.byCode[outcomeUpstreamUnavailableIdx],
	)
	return DailyPlatformStats{
		Total:                      total,
		OK:                         okCount,
		Failed:                     total - okCount,
		CacheHits:                  r.cacheHits,
		ByCode:                     byCode,
		AdmissionRateLimited:       adm429,
		UpstreamRateLimited:        up429,
		EgressRestricted:           egressRestr,
		EgressProxiedBlocked:       egressProxied,
		ContentBoundaryBlocked:     cbBlocked,
		SecurityRejectedBlocked:    secBlocked,
		NegativeCacheBlocked:       negBlocked,
		NegativeCacheUnavailable:   negUnavail,
		PlatformDisabled:           platDisabled,
		ContentBoundaryUnavailable: cbUnavailable,
		SyntheticTotal:             synTotal,
		SyntheticOK:                synOK,
		SyntheticFailed:            synTotal - synOK,
		SyntheticByCode:            synByCode,
		P50MS:                      computeLatencyQuantileMS(r.latencyBins, r.maxMS, 50),
		P95MS:                      computeLatencyQuantileMS(r.latencyBins, r.maxMS, 95),
		MaxMS:                      r.maxMS,
		ColdOK:                     r.coldOK,
		ColdP50MS:                  computeLatencyQuantileMS(r.coldLatencyBins, r.coldMaxMS, 50),
		ColdP95MS:                  computeLatencyQuantileMS(r.coldLatencyBins, r.coldMaxMS, 95),
		ColdMaxMS:                  r.coldMaxMS,
	}, true
}

type dailyBucket struct {
	valid                 bool
	dayID                 int64
	total                 uint64
	ok                    uint64
	failed                uint64
	cacheHits             uint64
	shanghaiHits          uint64
	syntheticProbeTotal   uint64
	syntheticProbeOK      uint64
	syntheticProbeFailed  uint64
	youtubeFinalizeOK     uint64
	youtubeFinalizeFailed uint64
	tiktokFinalizeOK      uint64
	tiktokFinalizeFailed  uint64
	latencyBins           [11]uint64
	maxMS                 uint64
	byPlatform            map[string]*dailyPlatformRecord
}

func (b *dailyBucket) reset(dayID int64) {
	*b = dailyBucket{
		valid: true,
		dayID: dayID,
	}
}

func (b *dailyBucket) getOrCreatePlatform(platform string) *dailyPlatformRecord {
	if b.byPlatform == nil {
		b.byPlatform = make(map[string]*dailyPlatformRecord, 4)
	}
	rec := b.byPlatform[platform]
	if rec == nil {
		rec = &dailyPlatformRecord{}
		b.byPlatform[platform] = rec
	}
	return rec
}

func (b *dailyBucket) snapshotForDay(dayID int64) DailyStatsBucket {
	out := DailyStatsBucket{
		Date:       formatShanghaiDayID(dayID),
		ByPlatform: make(map[string]DailyPlatformStats),
	}
	if !b.valid || b.dayID != dayID {
		return out
	}
	out.Total = b.total
	out.OK = b.ok
	out.Failed = b.failed
	out.CacheHits = b.cacheHits
	out.ShanghaiHits = b.shanghaiHits
	out.SyntheticProbeTotal = b.syntheticProbeTotal
	out.SyntheticProbeOK = b.syntheticProbeOK
	out.SyntheticProbeFailed = b.syntheticProbeFailed
	out.YouTubeFinalizeOK = b.youtubeFinalizeOK
	out.YouTubeFinalizeFailed = b.youtubeFinalizeFailed
	out.TikTokFinalizeOK = b.tiktokFinalizeOK
	out.TikTokFinalizeFailed = b.tiktokFinalizeFailed
	out.LatencyMS = DailyLatencySummary{
		P50MS: computeLatencyQuantileMS(b.latencyBins, b.maxMS, 50),
		P95MS: computeLatencyQuantileMS(b.latencyBins, b.maxMS, 95),
		MaxMS: b.maxMS,
	}
	for plat, rec := range b.byPlatform {
		if ps, nonZero := rec.snapshot(); nonZero {
			out.ByPlatform[plat] = ps
		}
	}
	return out
}

type hourlyBucket struct {
	valid     bool
	hourID    int64
	total     uint64
	ok        uint64
	failed    uint64
	cacheHits uint64
}

func (b *hourlyBucket) reset(hourID int64) {
	*b = hourlyBucket{
		valid:  true,
		hourID: hourID,
	}
}

func (b *hourlyBucket) snapshotForHour(hourID int64) HourlyStatsBucket {
	out := HourlyStatsBucket{
		HourStart: formatShanghaiHourID(hourID),
	}
	if !b.valid || b.hourID != hourID {
		return out
	}
	out.Total = b.total
	out.OK = b.ok
	out.Failed = b.failed
	out.CacheHits = b.cacheHits
	return out
}

func emptyDailyBuckets(now time.Time) []DailyStatsBucket {
	todayID := shanghaiDayID(now)
	out := make([]DailyStatsBucket, DailyStatsWindowDays)
	for i := 0; i < DailyStatsWindowDays; i++ {
		dID := todayID - int64(DailyStatsWindowDays-1-i)
		out[i] = DailyStatsBucket{
			Date:       formatShanghaiDayID(dID),
			ByPlatform: make(map[string]DailyPlatformStats),
		}
	}
	return out
}

func emptyHourlyBuckets(now time.Time) []HourlyStatsBucket {
	curHourID := shanghaiHourID(now)
	out := make([]HourlyStatsBucket, HourlyStatsWindowHours)
	for i := 0; i < HourlyStatsWindowHours; i++ {
		hID := curHourID - int64(HourlyStatsWindowHours-1-i)
		out[i] = HourlyStatsBucket{
			HourStart: formatShanghaiHourID(hID),
		}
	}
	return out
}

func (s *Stats) getDailyBucketLocked(now time.Time) *dailyBucket {
	dayID := shanghaiDayID(now)
	b := &s.daily[dailySlotIndex(dayID)]
	if !b.valid || b.dayID != dayID {
		b.reset(dayID)
	}
	return b
}

func (s *Stats) getHourlyBucketLocked(now time.Time) *hourlyBucket {
	hourID := shanghaiHourID(now)
	b := &s.hourly[hourlySlotIndex(hourID)]
	if !b.valid || b.hourID != hourID {
		b.reset(hourID)
	}
	return b
}

func (s *Stats) recordWindowOutcomeLocked(now time.Time, platform string, cIdx int, failureAttr failureAttributionKind, tiktokProxyConfigured bool, isSynthetic bool, isCacheHit bool, recordCold bool, elapsed time.Duration) {
	db := s.getDailyBucketLocked(now)
	db.total++
	if cIdx == outcomeOKIdx {
		db.ok++
	} else {
		db.failed++
	}
	if isSynthetic {
		db.syntheticProbeTotal++
		if cIdx == outcomeOKIdx {
			db.syntheticProbeOK++
		} else {
			db.syntheticProbeFailed++
		}
	}
	observeLatencyBins(&db.latencyBins, &db.maxMS, elapsed)
	prec := db.getOrCreatePlatform(platform)
	prec.byCode[cIdx]++
	if cIdx == outcomeRateLimitedIdx {
		if failureAttr == failureAttrAdmission429 {
			prec.admissionRateLimited++
		} else {
			prec.upstreamRateLimited++
		}
	} else if cIdx == outcomeUpstreamBlockedIdx {
		switch {
		case failureAttr == failureAttrNegativeCacheHit:
			prec.negativeCacheBlocked++
		case failureAttr == failureAttrSecurityRejected:
			prec.securityRejectedBlocked++
		case failureAttr == failureAttrContentBoundary:
			prec.contentBoundaryBlocked++
		case platform == "tiktok":
			if tiktokProxyConfigured {
				prec.egressProxiedBlocked++
			} else {
				prec.egressRestricted++
			}
		case platform == "vimeo" || strings.HasPrefix(platform, "vimeo_"):
			prec.egressRestricted++
		}
	} else if cIdx == outcomeContentUnavailableIdx {
		if failureAttr == failureAttrNegativeCacheHit {
			prec.negativeCacheUnavailable++
		}
	} else if cIdx == outcomeUpstreamUnavailableIdx {
		switch failureAttr {
		case failureAttrPlatformDisabled:
			prec.platformDisabled++
		case failureAttrContentBoundary:
			prec.contentBoundaryUnavailable++
		}
	}
	if isSynthetic {
		prec.syntheticByCode[cIdx]++
	}
	if isCacheHit {
		prec.cacheHits++
	}
	observeLatencyBins(&prec.latencyBins, &prec.maxMS, elapsed)
	if recordCold && cIdx == outcomeOKIdx {
		prec.coldOK++
		observeLatencyBins(&prec.coldLatencyBins, &prec.coldMaxMS, elapsed)
	}

	hb := s.getHourlyBucketLocked(now)
	hb.total++
	if cIdx == outcomeOKIdx {
		hb.ok++
	} else {
		hb.failed++
	}
}

type shanghaiHitsReader interface {
	ShanghaiTotalHits() uint64
}

func (s *Stats) readShanghaiTotalHits() (uint64, uint64, bool) {
	if s == nil || !s.hasShSrc.Load() {
		return 0, 0, false
	}
	s.mu.RLock()
	shSrc := s.shSrc
	gen := s.shSrcGen
	s.mu.RUnlock()
	if shSrc == nil {
		return 0, gen, false
	}
	if fast, ok := shSrc.(shanghaiHitsReader); ok {
		return fast.ShanghaiTotalHits(), gen, true
	}
	return shSrc.ShanghaiStatsSnapshot().Total.Hits, gen, true
}

func (s *Stats) readShanghaiSnapshot() (shresolver.StatsSnapshot, uint64, bool) {
	if s == nil || !s.hasShSrc.Load() {
		return shresolver.StatsSnapshot{Mode: "off"}, 0, false
	}
	s.mu.RLock()
	shSrc := s.shSrc
	gen := s.shSrcGen
	s.mu.RUnlock()
	if shSrc == nil {
		return shresolver.StatsSnapshot{Mode: "off"}, gen, false
	}
	return shSrc.ShanghaiStatsSnapshot(), gen, true
}

func (s *Stats) applyShanghaiHitsDeltaLocked(now time.Time, curHits uint64, shGen uint64, hasSh bool) {
	if !hasSh || s.shSrc == nil || s.shSrcGen != shGen {
		return
	}
	if curHits > s.lastSyncedShanghaiHits {
		delta := curHits - s.lastSyncedShanghaiHits
		s.lastSyncedShanghaiHits = curHits
		s.getDailyBucketLocked(now).shanghaiHits += delta
	}
}

func (s *Stats) applyShanghaiDeltaLocked(now time.Time, shSnap shresolver.StatsSnapshot, shGen uint64, hasSh bool) {
	s.applyShanghaiHitsDeltaLocked(now, shSnap.Total.Hits, shGen, hasSh)
}

func (s *Stats) syncShanghaiHits(now time.Time) {
	if s == nil || !s.hasShSrc.Load() {
		return
	}
	shSnap, shGen, hasSh := s.readShanghaiSnapshot()
	if !hasSh {
		return
	}
	s.mu.Lock()
	s.applyShanghaiDeltaLocked(now, shSnap, shGen, hasSh)
	s.mu.Unlock()
}
