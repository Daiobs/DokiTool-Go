package fetch

import (
	"context"
	"crypto/x509"
	"net"
	"net/http"
	"net/netip"

	"github.com/bogdanfinn/tls-client/profiles"
)

const xhsChrome131UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

var xhsPageHosts = AllowHosts("xiaohongshu.com", "www.xiaohongshu.com", "rednote.com", "www.rednote.com", "xhslink.com", "www.xhslink.com", "xhs.com", "www.xhs.com")

// NewXiaohongshuPages changes ONLY the HTTPS xiaohongshu-page handshake using
// the Chrome 131 browser profile. Client.Do still owns URL/DNS/public-IP checks
// and bounded decoding. HTTP shortlinks, media probes, and every other purpose
// retain pooled standard transport (or unpooled strict HTTP/1.1 for StrictMediaHeaders).
func NewXiaohongshuPages() *Client {
	return NewXiaohongshuPagesWithProfile(ProfileChrome131)
}

// NewXiaohongshuPagesWithProfile creates a Client enrolling HTTPS
// xiaohongshu-page requests in profile (or standard transport if ProfileStandard).
func NewXiaohongshuPagesWithProfile(profile BrowserProfile) *Client {
	client := New()
	if IsBrowserProfile(profile) {
		client.WithPurposeRules(XiaohongshuPageRule(profile))
	}
	return client
}

func xhsPageDispatch(standard, browser roundTrip) roundTrip {
	rule := XiaohongshuPageRule(ProfileChrome131)
	return func(req *http.Request, ips []netip.Addr, policy Policy) (*http.Response, error) {
		if policy.Purpose != rule.Purpose {
			return standard(req, ips, policy)
		}
		if !validatePurposeRuleRequest(req, policy, rule, true) {
			return nil, ErrPolicy
		}
		if req.URL.Scheme == "http" {
			return standard(req, ips, policy)
		}
		return browser(req, ips, policy)
	}
}

func boundedChrome131(headerLimit int64) profiles.ClientProfile {
	return boundedClientProfile(profiles.Chrome_131, headerLimit)
}

func chrome131WithDial(req *http.Request, ips []netip.Addr, policy Policy,
	dial func(context.Context, string, string) (net.Conn, error), roots *x509.CertPool,
) (*http.Response, error) {
	return browserRoundTripWithDial(req, ips, policy, XiaohongshuPageRule(ProfileChrome131), dial, roots)
}
