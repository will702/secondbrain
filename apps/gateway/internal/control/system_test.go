package control

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestLoadLevelThresholds(t *testing.T) {
	if got := LoadLevel(0); got != "light" {
		t.Fatalf("LoadLevel(0) = %q, want light", got)
	}
	if got := LoadLevel(30); got != "light" {
		t.Fatalf("LoadLevel(30) = %q, want light", got)
	}
	if got := LoadLevel(50); got != "normal" {
		t.Fatalf("LoadLevel(50) = %q, want normal", got)
	}
	if got := LoadLevel(70); got != "heavy" {
		t.Fatalf("LoadLevel(70) = %q, want heavy", got)
	}
}

func TestValidatePmaxTarget(t *testing.T) {
	validPlan := "plan-20260101-120000-42.tsv"
	validRow := "0123456789abcdef"

	if err := ValidatePmaxTarget(validPlan, validRow); err != nil {
		t.Fatalf("expected valid target to pass, got %v", err)
	}

	invalidCases := [][2]string{
		{"../etc/passwd", validRow},
		{validPlan, "nothex"},
		{"plan-x.tsv;rm -rf", validRow},
		{"notaplan.tsv", validRow},
		{validPlan, "0123456789ABCDEF"}, // uppercase rejected per spec
	}
	for _, tc := range invalidCases {
		if err := ValidatePmaxTarget(tc[0], tc[1]); err == nil {
			t.Fatalf("expected invalid case (%q, %q) to fail", tc[0], tc[1])
		}
	}
}

func TestCheckSameOrigin(t *testing.T) {
	allowed := []string{"http://localhost:3000"}

	r1 := httptest.NewRequest("POST", "http://127.0.0.1:8000/pmax/pending/a/b/approve", nil)
	if err := CheckSameOrigin(r1, allowed); err != nil {
		t.Fatalf("empty origin should pass: %v", err)
	}

	r2 := httptest.NewRequest("POST", "http://127.0.0.1:8000/pmax/pending/a/b/approve", nil)
	r2.Header.Set("Origin", "http://localhost:3000")
	if err := CheckSameOrigin(r2, allowed); err != nil {
		t.Fatalf("allowed origin should pass: %v", err)
	}

	r3 := httptest.NewRequest("POST", "http://127.0.0.1:8000/pmax/pending/a/b/approve", nil)
	r3.Host = "127.0.0.1:8000"
	r3.Header.Set("Origin", "http://127.0.0.1:8000")
	if err := CheckSameOrigin(r3, allowed); err != nil {
		t.Fatalf("matching host origin should pass: %v", err)
	}

	r4 := httptest.NewRequest("POST", "http://127.0.0.1:8000/pmax/pending/a/b/approve", nil)
	r4.Header.Set("Origin", "https://evil.example")
	if err := CheckSameOrigin(r4, allowed); err == nil {
		t.Fatalf("cross-origin request must be refused")
	}
}

func TestWriteLoadSnapshotAtomic(t *testing.T) {
	tmp := t.TempDir()
	t.Setenv("PMAX_STATE", tmp)

	load := SystemLoad{
		Today: LoadWindow{BookedPct: 82, Level: "heavy"},
		Week:  LoadWindow{BookedPct: 45, Level: "normal"},
	}
	if ok := WriteLoadSnapshot(load); !ok {
		t.Fatalf("expected WriteLoadSnapshot to succeed")
	}
	b, err := os.ReadFile(filepath.Join(tmp, "load.json"))
	if err != nil {
		t.Fatalf("failed reading load.json: %v", err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(b, &parsed); err != nil {
		t.Fatalf("invalid json: %v", err)
	}
	if parsed["level"] != "heavy" {
		t.Fatalf("got level %v, want heavy", parsed["level"])
	}
	if int(parsed["today_booked_pct"].(float64)) != 82 {
		t.Fatalf("got today_booked_pct %v, want 82", parsed["today_booked_pct"])
	}
	if _, err := time.Parse(time.RFC3339Nano, parsed["generated_at"].(string)); err != nil {
		t.Fatalf("generated_at not RFC3339: %v", err)
	}
	if _, err := os.Stat(filepath.Join(tmp, "load.json.tmp")); !os.IsNotExist(err) {
		t.Fatalf("tmp file must not remain after atomic rename")
	}
}

func TestWriteLoadSnapshotSkipsMissingDir(t *testing.T) {
	tmp := filepath.Join(t.TempDir(), "missing")
	t.Setenv("PMAX_STATE", tmp)
	load := SystemLoad{
		Today: LoadWindow{BookedPct: 10, Level: "light"},
		Week:  LoadWindow{BookedPct: 10, Level: "light"},
	}
	if ok := WriteLoadSnapshot(load); ok {
		t.Fatalf("expected false when PMAX_STATE does not exist")
	}
	if _, err := os.Stat(tmp); !os.IsNotExist(err) {
		t.Fatalf("must not create missing PMAX_STATE directory")
	}
}
