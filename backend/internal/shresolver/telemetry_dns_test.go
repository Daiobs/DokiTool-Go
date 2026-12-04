package shresolver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/Brilliant666/DokiTool-Go/backend/internal/fetch"
)

type staticJSONExecutor struct {
	body []byte
}

func (e staticJSONExecutor) Do(_ context.Context, req fetch.Request) (fetch.Response, error) {
	return fetch.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": {"application/json"}},
		Body:       e.body,
		URL:        req.URL,
	}, nil
}

func TestShanghaiDNSBreakdownTelemetry(t *testing.T) {
	const key1080 = "/video/tos/cn/tos-cn-v-0015/object1080"
	expHex := fmt.Sprintf("%x", time.Now().Unix()+3600)
	sig := strings.Repeat("a", 32)
	payload, err := json.Marshal(WorkResponse{
		Protocol: ProtocolV2,
		AwemeID:  "7400000000000000001",
		VideoID:  wireVideo,
		Renditions: map[string][]string{
			key1080: {
				fmt.Sprintf("https://v26-good.douyinvod.com/%s/%s%s/?a=6383", sig, expHex, key1080),
				fmt.Sprintf("https://v26-timeout.douyinvod.com/%s/%s%s/?a=6383", sig, expHex, key1080),
				fmt.Sprintf("https://v26-nxdomain.douyinvod.com/%s/%s%s/?a=6383", sig, expHex, key1080),
				fmt.Sprintf("https://v26-private.douyinvod.com/%s/%s%s/?a=6383", sig, expHex, key1080),
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal work response: %v", err)
	}

	client, err := NewClient(testEndpoint, wireToken, staticJSONExecutor{body: payload})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	client.hostLookupLimit = 40 * time.Millisecond
	client.WithLookupNetIP(func(ctx context.Context, _, host string) ([]netip.Addr, error) {
		switch host {
		case "v26-good.douyinvod.com":
			return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
		case "v26-timeout.douyinvod.com":
			<-ctx.Done()
			return nil, ctx.Err()
		case "v26-nxdomain.douyinvod.com":
			return nil, errors.New("no such host")
		case "v26-private.douyinvod.com":
			return []netip.Addr{netip.MustParseAddr("10.0.0.1")}, nil
		default:
			return nil, errors.New("unexpected host")
		}
	})

	ctx := WithChannel(context.Background(), ChannelOwner)
	work, err := client.ResolveWork(ctx, "7400000000000000001")
	if err != nil {
		t.Fatalf("ResolveWork first call failed: %v", err)
	}
	if work == nil || len(work.Renditions[key1080]) != 1 {
		t.Fatalf("expected only 1 validated public rendition, got %+v", work)
	}

	// Second call hits DNS cache for v26-good while re-probing the 3 uncached bad hosts.
	if _, err := client.ResolveWork(ctx, "7400000000000000001"); err != nil {
		t.Fatalf("ResolveWork second call failed: %v", err)
	}

	snap := client.ShanghaiStatsSnapshot()
	got := snap.Total
	if got.Hits != 2 || got.Fallbacks != 0 {
		t.Fatalf("hits/fallbacks = (%d, %d), want (2, 0)", got.Hits, got.Fallbacks)
	}
	if got.DNSCacheHits != 1 || got.DNSCacheMisses != 7 {
		t.Fatalf("dns cache hits/misses = (%d, %d), want (1, 7)", got.DNSCacheHits, got.DNSCacheMisses)
	}
	if got.DNSHostTimeouts != 2 || got.DNSHostErrors != 2 || got.DNSNonPublicRejected != 2 {
		t.Fatalf("dns breakdown = (timeouts=%d errors=%d non_public=%d), want (2, 2, 2)",
			got.DNSHostTimeouts, got.DNSHostErrors, got.DNSNonPublicRejected)
	}
	// Verify channel and platform attribution parity.
	if snap.ByChannel.Owner.DNSHostTimeouts != 2 || snap.ByChannel.Anonymous.DNSHostTimeouts != 0 {
		t.Fatalf("by_channel attribution mismatch: owner=%+v anon=%+v", snap.ByChannel.Owner, snap.ByChannel.Anonymous)
	}
	if snap.ByPlatform.Douyin.DNSNonPublicRejected != 2 || snap.ByPlatform.Bilibili.DNSNonPublicRejected != 0 {
		t.Fatalf("by_platform attribution mismatch: douyin=%+v bilibili=%+v", snap.ByPlatform.Douyin, snap.ByPlatform.Bilibili)
	}
}
