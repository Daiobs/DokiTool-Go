package fetch

import (
	"net/http"
	"net/netip"
	"net/url"
)

const tiktokChrome131UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

var tiktokPageHosts = AllowHosts("www.tiktok.com")

// NewTikTokPages changes ONLY the HTTPS tiktok-page hydration handshake to use
// the pooled Chrome 131 browser profile. Client.Do still owns URL/DNS/public-IP
// checks, proxy policy checks, and bounded body decoding. Shortlinks,
// tiktok-play-302 hops, and every other purpose retain standard pooled transport.
func NewTikTokPages() *Client {
	return NewTikTokPagesWithProfile(ProfileChrome131)
}

// NewTikTokPagesWithProfile creates a Client enrolling HTTPS tiktok-page
// requests in profile (or standard transport if ProfileStandard).
func NewTikTokPagesWithProfile(profile BrowserProfile) *Client {
	client := New()
	if IsBrowserProfile(profile) {
		client.WithPurposeRules(TikTokPageRule(profile))
	}
	return client
}

func validateTikTokPageRequest(req *http.Request, policy Policy) bool {
	return validatePurposeRuleRequest(req, policy, TikTokPageRule(ProfileChrome131), false)
}

func tiktokPageDispatch(standard, browser roundTrip) roundTrip {
	rule := TikTokPageRule(ProfileChrome131)
	return func(req *http.Request, ips []netip.Addr, policy Policy) (*http.Response, error) {
		if policy.Purpose != rule.Purpose {
			return standard(req, ips, policy)
		}
		if !validatePurposeRuleRequest(req, policy, rule, false) {
			return nil, ErrPolicy
		}
		return browser(req, ips, policy)
	}
}

func tiktokProxyDispatch(standard, browser proxyRoundTripFunc) proxyRoundTripFunc {
	rule := TikTokPageRule(ProfileChrome131)
	return func(req *http.Request, proxyURL *url.URL, policy Policy) (*http.Response, error) {
		if policy.Purpose != rule.Purpose {
			return standard(req, proxyURL, policy)
		}
		if proxyURL == nil || !validatePurposeRuleRequest(req, policy, rule, false) || !isAllowedProxyTargetHost(req.URL.Hostname()) {
			return nil, ErrPolicy
		}
		return browser(req, proxyURL, policy)
	}
}
