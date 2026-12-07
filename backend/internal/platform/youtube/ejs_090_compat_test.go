package youtube

import (
	"context"
	"strings"
	"testing"
)

// TestEJS090PrototypeInheritanceHelperAndPoolCompatibility verifies:
//  1. Vendored yt-dlp/ejs 0.9.0 assets load cleanly through the esbuild
//     require()/jsc.default glue inside zero-permission Deno.
//  2. Preprocessing preserves prototype-inheritance helper calls (yt-dlp/ejs#79,
//     PR #81 / DokiTool-Go Issue #76 main-variant regression where g.z(...) was
//     previously dropped, causing TypeError: a.addOnDisposeCallback is not a function).
//  3. The preprocessed_player emitted by ejs 0.9.0 executes identically across
//     both persistent worker-pool and oneshot SolveWithKey modes.
func TestEJS090PrototypeInheritanceHelperAndPoolCompatibility(t *testing.T) {
	const protoHelperPlayerJS = `var _yt_player={};
(function(g){
  var window=this;
  g.sts={signatureTimestamp:20780};
  g.Base=function(){};
  g.Base.prototype.addOnDisposeCallback=function(v){return "PROTO_N_"+v;};
  g.z=function(a,b){a.prototype=Object.create(b.prototype);a.prototype.constructor=a;};
  g.Sub=function(){};
  g.z(g.Sub,g.Base);
  function U(u){this.m={};}
  U.prototype.set=function(k,v){this.m[k]=v;};
  U.prototype.get=function(k){return this.m[k];};
  U.prototype.clone=function(){return new U("");};
  U.prototype.apply=function(){
    if(this.m.s){var d=decodeURIComponent(this.m.s);this.m.s=encodeURIComponent("SOLVED_SIG_"+d.split("").reverse().join(""));}
    if(this.m.n){var s=new g.Sub();this.m.n=s.addOnDisposeCallback(this.m.n);}
  };
  var makeUrl=function(raw,k,v){
    var u=new U(raw);
    u.set("alr","yes");
    if(k&&v!==undefined){u.set(k,v);}
    return u;
  };
})(_yt_player);`

	denoBin := resolveTestDenoBinary(t)
	ctx := context.Background()

	poolSB, err := NewEJSSandbox(SandboxConfig{
		DenoBinary:     denoBin,
		EJSDir:         "testdata/ejs",
		MaxConcurrency: 2,
		Mode:           EJSModePool,
	})
	if err != nil {
		t.Fatalf("NewEJSSandbox(pool) failed: %v", err)
	}
	t.Cleanup(func() { _ = poolSB.Close() })

	if poolSB.LibSHA256() != OfficialEJSLibSHA256 || poolSB.CoreSHA256() != OfficialEJSCoreSHA256 {
		t.Fatalf("unexpected verified ejs digests: lib=%s core=%s", poolSB.LibSHA256(), poolSB.CoreSHA256())
	}

	preprocessed, err := poolSB.PreprocessAndProbePlayer(ctx, protoHelperPlayerJS)
	if err != nil {
		t.Fatalf("PreprocessAndProbePlayer failed on #79 prototype-helper player: %v", err)
	}
	if !strings.Contains(preprocessed, "g.z(g.Sub, g.Base)") && !strings.Contains(preprocessed, "g.z(g.Sub,g.Base)") {
		t.Fatalf("expected preprocessed player to preserve prototype helper call g.z(g.Sub, g.Base)")
	}

	gotN, gotSig, err := poolSB.SolveWithKey(ctx, "proto79:main:v1", preprocessed, []string{"n_probe_79"}, []string{"abcd"})
	if err != nil {
		t.Fatalf("pool SolveWithKey failed: %v", err)
	}
	if gotN["n_probe_79"] != "PROTO_N_n_probe_79" {
		t.Fatalf("pool solved n = %q, want %q", gotN["n_probe_79"], "PROTO_N_n_probe_79")
	}
	if gotSig["abcd"] != "SOLVED_SIG_dcba" {
		t.Fatalf("pool solved sig = %q, want %q", gotSig["abcd"], "SOLVED_SIG_dcba")
	}

	oneshotSB, err := NewEJSSandbox(SandboxConfig{
		DenoBinary:     denoBin,
		EJSDir:         "testdata/ejs",
		MaxConcurrency: 2,
		Mode:           EJSModeOneshot,
	})
	if err != nil {
		t.Fatalf("NewEJSSandbox(oneshot) failed: %v", err)
	}
	gotN2, gotSig2, err := oneshotSB.SolveWithKey(ctx, "proto79:main:v1", preprocessed, []string{"n_probe_79"}, []string{"abcd"})
	if err != nil {
		t.Fatalf("oneshot SolveWithKey failed: %v", err)
	}
	if gotN2["n_probe_79"] != "PROTO_N_n_probe_79" || gotSig2["abcd"] != "SOLVED_SIG_dcba" {
		t.Fatalf("oneshot solve mismatch: n=%v sig=%v", gotN2, gotSig2)
	}

	// Verify Muse Low-A2 cleanup: bundle glue enforces native structuredClone fail-closed
	// and never ships the semantically broken JSON.parse(JSON.stringify(...)) polyfill.
	if strings.Contains(poolSB.bundleJS, "JSON.parse(JSON.stringify") {
		t.Fatal("ejs bundle glue must not contain JSON.parse(JSON.stringify) structuredClone polyfill")
	}
	if !strings.Contains(poolSB.bundleJS, "Missing native structuredClone runtime support") {
		t.Fatal("ejs bundle glue must fail closed if native structuredClone is unavailable")
	}
}
