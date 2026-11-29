package ytengine

import (
	"context"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// This opt-in check uses the official hash-locked release, never a shell shim.
// All extractor requests terminate at tiny local fixtures. The custom CA is a
// test trust anchor via no-certifi/SSL_CERT_FILE, not disabled certificate checks.
func TestPinnedYTDLPGateHandshake(t *testing.T) {
	bin := os.Getenv("YTDLP_TEST_BINARY")
	if bin == "" {
		t.Skip("set YTDLP_TEST_BINARY to the pinned release for controlled handshake")
	}
	ports, err := parseGatePorts(os.Getenv("YTDLP_TEST_GATE_PORTS"))
	if err != nil {
		t.Fatal(err)
	}
	if len(ports) == 0 {
		ports = testGatePorts(t, 2)
	}
	for _, scheme := range []string{"http", "https"} {
		t.Run(scheme, func(t *testing.T) {
			var hits atomic.Int64
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				hits.Add(1)
				if r.Header.Get("Proxy-Authorization") != "" {
					t.Error("proxy credentials reached upstream")
				}
				w.Header().Set("Content-Type", "video/mp4")
				w.Header().Set("Content-Length", "16")
				if r.Method != "HEAD" {
					_, _ = w.Write([]byte("fixture metadata"))
				}
			})
			var up *httptest.Server
			if scheme == "https" {
				up = httptest.NewTLSServer(handler)
			} else {
				up = httptest.NewServer(handler)
			}
			defer up.Close()
			upURL, _ := url.Parse(up.URL)
			e, err := New(Config{BinaryPath: bin, GatePorts: ports, AllowedOutboundHost: func(h string) bool { return h == "example.com" }, Resolver: &countingGateResolver{}})
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = e.Close() })
			hooks := gateTestHooks{dialAddr: func(netip.Addr, string) string { return upURL.Host }}
			if scheme == "https" {
				hooks.rootCAs = certPoolFromCert(up.Certificate())
			}
			e = e.withGateTestHooks(hooks)
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			gate, closeGate, err := e.startOutboundGate(ctx)
			if err != nil {
				t.Fatal(err)
			}
			defer closeGate()
			args := e.commandArgsWithProxy(scheme+"://example.com/controlled.mp4", gate)
			// Insert controlled extractor/trust options before the terminal -- URL.
			tail := append([]string(nil), args[len(args)-2:]...)
			args = append(args[:len(args)-2], "--force-generic-extractor", "--skip-download")
			var ca string
			if scheme == "https" {
				ca = filepath.Join(t.TempDir(), "fixture-ca.pem")
				if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: up.Certificate().Raw}), 0600); err != nil {
					t.Fatal(err)
				}
				// Pinned options.py supports no-certifi; networking/_helper.py then
				// loads default SSL trust, including OpenSSL SSL_CERT_FILE. There is
				// no --cacert option in this release.
				args = append(args, "--compat-options", "no-certifi")
			}
			args = append(args, tail...)
			cmd := exec.CommandContext(ctx, e.binaryPath, args...)
			tmp := t.TempDir()
			cmd.Dir = tmp
			cmd.Env = buildIsolatedEnv(tmp, e.envPath)
			if ca != "" {
				cmd.Env = append(cmd.Env, "SSL_CERT_FILE="+ca)
			}
			stdout := &limitedBuffer{max: defaultMaxStdoutBytes}
			stderr := &limitedBuffer{max: defaultMaxStderrBytes}
			cmd.Stdout = stdout
			cmd.Stderr = stderr
			if err := cmd.Run(); err != nil {
				t.Fatalf("pinned yt-dlp %s handshake failed: exit=%v upstream_requests=%d stderr=%s", scheme, err, hits.Load(), redactGateDiagnostic(stderr.String(), gate))
			}
			var info Info
			if err := json.Unmarshal(stdout.Bytes(), &info); err != nil {
				t.Fatal("pinned extractor did not return metadata JSON")
			}
			if info.ID != "controlled" || hits.Load() == 0 {
				t.Fatalf("unexpected controlled result id=%q requests=%d", info.ID, hits.Load())
			}
			t.Logf("pinned %s %s authenticated handshake: upstream_requests=%d", PinnedVersion, scheme, hits.Load())
		})
	}
}

// Only used for the controlled fixture diagnostic. Never print raw command args
// or stderr: yt-dlp may include the authenticated proxy URL in an error.
func redactGateDiagnostic(message, gate string) string {
	parsed, err := url.Parse(gate)
	if err != nil || parsed.User == nil {
		return "[diagnostic omitted: invalid proxy credential context]"
	}
	password, _ := parsed.User.Password()
	if password == "" {
		return "[diagnostic omitted: missing proxy credential context]"
	}
	message = strings.NewReplacer(gate, "[task proxy]", gateAuth(parsed), "[proxy authorization]", parsed.User.String(), "[proxy userinfo]", password, "[proxy password]").Replace(message)
	if len(message) > 2048 {
		message = message[:2048]
	}
	return message
}

func TestGateDiagnosticRedactsCredential(t *testing.T) {
	gate := "http://task:controlled-secret@127.0.0.1:19001"
	parsed, _ := url.Parse(gate)
	message := gate + " " + parsed.User.String() + " " + gateAuth(parsed) + " controlled-secret"
	redacted := redactGateDiagnostic(message, gate)
	for _, secret := range []string{gate, parsed.User.String(), gateAuth(parsed), "controlled-secret"} {
		if strings.Contains(redacted, secret) {
			t.Fatal("proxy credential survived diagnostic redaction")
		}
	}
}

type staticGateResolver struct {
	ips []netip.Addr
}

func (r staticGateResolver) LookupNetIP(context.Context, string, string) ([]netip.Addr, error) {
	return r.ips, nil
}

func TestResolvePublicHostIPsOrdersIPv4FirstAndRejectsMixedPrivate(t *testing.T) {
	v6 := netip.MustParseAddr("2606:2800:220:1:248:1893:25c8:1946")
	v4a := netip.MustParseAddr("93.184.216.34")
	v4b := netip.MustParseAddr("93.184.216.35")

	got, err := resolvePublicHostIPs(context.Background(), "example.com", func(h string) bool { return h == "example.com" }, staticGateResolver{ips: []netip.Addr{v6, v4a, v4b}})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got) != 3 || got[0] != v4a || got[1] != v4b || got[2] != v6 {
		t.Fatalf("expected IPv4-first order [%s, %s, %s], got %v", v4a, v4b, v6, got)
	}

	if _, err := resolvePublicHostIPs(context.Background(), "example.com", func(h string) bool { return h == "example.com" }, staticGateResolver{ips: []netip.Addr{v4a, netip.MustParseAddr("127.0.0.1")}}); err == nil {
		t.Fatal("mixed public + private DNS response must be rejected")
	}
}
