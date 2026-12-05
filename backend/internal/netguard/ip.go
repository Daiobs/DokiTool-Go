// Package netguard provides shared outbound anti-SSRF IP classification,
// proxy target host validation, and instantiable bounded public-IP DNS caches.
//
// Security boundary: this package NEVER holds a package-level global DNS cache.
// Each trust domain (fetch.Client, ytengine outbound gate, shresolver validator)
// must instantiate and own its own isolated *PublicDNSCache instance.
package netguard

import (
	"net/netip"
	"strings"
)

var (
	global6  = netip.MustParsePrefix("2000::/3")
	blocked4 = parsePrefixes(
		"0.0.0.0/8",
		"10.0.0.0/8",
		"100.64.0.0/10",
		"127.0.0.0/8",
		"169.254.0.0/16",
		"172.16.0.0/12",
		"192.0.0.0/24",
		"192.0.2.0/24",
		"192.168.0.0/16",
		"192.88.99.0/24",
		"198.18.0.0/15",
		"198.51.100.0/24",
		"203.0.113.0/24",
		"224.0.0.0/3",
	)
	blocked6 = parsePrefixes(
		"2001::/23",
		"2001:db8::/32",
		"2002::/16",
		"3fff::/20",
	)
	blockedProxyTargetSuffixes = []string{
		".localhost",
		".local",
		".internal",
		".lan",
		".home",
		".arpa",
		".localdomain",
		".corp",
	}
)

func parsePrefixes(values ...string) []netip.Prefix {
	out := make([]netip.Prefix, 0, len(values))
	for _, value := range values {
		out = append(out, netip.MustParsePrefix(value))
	}
	return out
}

// PublicIP enforces the reserved-network anti-SSRF boundary.
// Invalid addresses, zoned IPv6 addresses, and IPv4-mapped IPv6 addresses
// (4-in-6) are strictly rejected rather than silently reinterpreted.
func PublicIP(ip netip.Addr) bool {
	if !ip.IsValid() || ip.Zone() != "" || ip.Is4In6() {
		return false
	}
	if ip.Is4() {
		for _, prefix := range blocked4 {
			if prefix.Contains(ip) {
				return false
			}
		}
		return true
	}
	if !global6.Contains(ip) {
		return false
	}
	for _, prefix := range blocked6 {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

// AllPublicIPs reports whether ips is non-empty and every address satisfies PublicIP.
func AllPublicIPs(ips []netip.Addr) bool {
	if len(ips) == 0 {
		return false
	}
	for _, ip := range ips {
		if !PublicIP(ip) {
			return false
		}
	}
	return true
}

// OrderIPv4First returns a copy of ips with IPv4 addresses placed ahead of IPv6
// addresses while preserving relative order within each family.
func OrderIPv4First(ips []netip.Addr) []netip.Addr {
	ordered := make([]netip.Addr, 0, len(ips))
	for _, ip := range ips {
		unmapped := ip.Unmap()
		if unmapped.Is4() {
			ordered = append(ordered, unmapped)
		}
	}
	for _, ip := range ips {
		unmapped := ip.Unmap()
		if !unmapped.Is4() {
			ordered = append(ordered, unmapped)
		}
	}
	return ordered
}

// NormalizeHost canonicalizes a DNS hostname for case-insensitive,
// trailing-dot-insensitive lookups and cache keys.
func NormalizeHost(host string) string {
	return strings.ToLower(strings.TrimRight(strings.TrimSpace(host), "."))
}

// IsAllowedProxyTargetHost enforces the non-IP public-FQDN SSRF boundary when
// DNS resolution is delegated to an external proxy gateway.
func IsAllowedProxyTargetHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	if h == "" || h == "localhost" || !strings.Contains(h, ".") || strings.Contains(h, "..") || strings.HasPrefix(h, ".") || strings.HasSuffix(h, ".") {
		return false
	}
	if _, err := netip.ParseAddr(h); err == nil {
		return false
	}
	for _, suffix := range blockedProxyTargetSuffixes {
		if strings.HasSuffix(h, suffix) {
			return false
		}
	}
	return true
}
