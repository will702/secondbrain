package control

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/errgroup"
)

const (
	HeavyPct = 70
	LightPct = 30
)

var appNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,40}$`)

type LoadWindow struct {
	BookedPct     int    `json:"booked_pct"`
	BookedMinutes int    `json:"booked_minutes"`
	FreeMinutes   int    `json:"free_minutes"`
	Level         string `json:"level"`
}

type SystemLoad struct {
	Today LoadWindow `json:"today"`
	Week  LoadWindow `json:"week"`
}

type RecentRun struct {
	Agent     string    `json:"agent"`
	Purpose   string    `json:"purpose"`
	Model     string    `json:"model"`
	Status    string    `json:"status"`
	LatencyMs *int      `json:"latency_ms"`
	Error     *string   `json:"error"`
	At        time.Time `json:"at"`
}

type IntegrationItem struct {
	Provider     string     `json:"provider"`
	Status       string     `json:"status"`
	LastSyncedAt *time.Time `json:"last_synced_at"`
}

type AppCliStatus struct {
	Enabled bool             `json:"enabled"`
	Apps    []AppCliItemInfo `json:"apps"`
}

type AppCliItemInfo struct {
	Name      string `json:"name"`
	Installed bool   `json:"installed"`
}

type ActivityItem struct {
	Kind   string         `json:"kind"`
	At     time.Time      `json:"at"`
	Actor  string         `json:"actor"`
	Action string         `json:"action"`
	Object map[string]any `json:"object"`
	Detail map[string]any `json:"detail"`
}

func LoadLevel(bookedPct int) string {
	if bookedPct >= HeavyPct {
		return "heavy"
	}
	if bookedPct <= LightPct {
		return "light"
	}
	return "normal"
}

func WorkHoursPerDay(workHours map[string]any) int {
	startHour, endHour := 9, 22
	if workHours != nil {
		if s, ok := workHours["start"].(string); ok {
			if parts := strings.Split(s, ":"); len(parts) > 0 {
				if v, err := strconv.Atoi(parts[0]); err == nil {
					startHour = v
				}
			}
		}
		if e, ok := workHours["end"].(string); ok {
			if parts := strings.Split(e, ":"); len(parts) > 0 {
				if v, err := strconv.Atoi(parts[0]); err == nil {
					endHour = v
				}
			}
		}
	}
	diff := endHour - startHour
	if diff < 1 {
		return 1
	}
	return diff
}

func ComputeWindowLoad(ctx context.Context, db *pgxpool.Pool, user *User, days float64) (LoadWindow, error) {
	now := time.Now().UTC()
	until := now.Add(time.Duration(days * float64(24*time.Hour)))

	rows, err := db.Query(ctx, `
		SELECT starts_at, ends_at
		FROM events
		WHERE user_id = $1::uuid
		  AND starts_at >= $2
		  AND starts_at < $3
		  AND all_day = false
		  AND kind IN ('hard', 'deadline', 'focus')
	`, user.ID, now, until)
	if err != nil {
		return LoadWindow{}, err
	}
	defer rows.Close()

	var busyMinutes float64
	for rows.Next() {
		var s, e time.Time
		if err := rows.Scan(&s, &e); err != nil {
			return LoadWindow{}, err
		}
		dur := e.Sub(s).Minutes()
		if dur > 0 {
			busyMinutes += dur
		}
	}
	if err := rows.Err(); err != nil {
		return LoadWindow{}, err
	}

	capacity := days * float64(WorkHoursPerDay(user.WorkHours)) * 60.0
	pct := 0
	if capacity > 0 {
		pct = int(math.Round(100.0 * busyMinutes / capacity))
		if pct > 100 {
			pct = 100
		}
		if pct < 0 {
			pct = 0
		}
	}
	bookedMin := int(busyMinutes)
	freeMin := int(capacity - busyMinutes)
	if freeMin < 0 {
		freeMin = 0
	}
	return LoadWindow{
		BookedPct:     pct,
		BookedMinutes: bookedMin,
		FreeMinutes:   freeMin,
		Level:         LoadLevel(pct),
	}, nil
}

func ComputeBookedLoad(ctx context.Context, db *pgxpool.Pool, user *User) (SystemLoad, error) {
	var (
		today LoadWindow
		week  LoadWindow
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		var err error
		today, err = ComputeWindowLoad(gctx, db, user, 1)
		return err
	})
	g.Go(func() error {
		var err error
		week, err = ComputeWindowLoad(gctx, db, user, 7)
		return err
	})
	if err := g.Wait(); err != nil {
		return SystemLoad{}, err
	}
	return SystemLoad{Today: today, Week: week}, nil
}

func StateDir() string {
	if env := os.Getenv("PMAX_STATE"); env != "" {
		return env
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".local", "state", "pmax")
}

func WriteLoadSnapshot(load SystemLoad) bool {
	dir := StateDir()
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return false
	}
	payload := map[string]any{
		"generated_at":     time.Now().UTC().Format(time.RFC3339Nano),
		"level":            load.Today.Level,
		"today_booked_pct": load.Today.BookedPct,
		"week_level":       load.Week.Level,
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return false
	}
	tmp := filepath.Join(dir, "load.json.tmp")
	target := filepath.Join(dir, "load.json")
	if err := os.WriteFile(tmp, b, 0o644); err != nil {
		return false
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return false
	}
	return true
}

// ProbeCache caches external status probes (AI server, pmax binary, cli-anything PATH)
// for a short TTL so high-frequency Control Center refreshes complete in <5ms.
type ProbeCache struct {
	mu          sync.Mutex
	ttl         time.Duration
	aiAt        time.Time
	aiVal       map[string]any
	pmaxAt      time.Time
	pmaxVal     map[string]any
	appCliAt    time.Time
	appCliVal   AppCliStatus
	pmaxBinPath string
	llmBaseURL  string
	appAllowed  string
	appleEnable bool
}

func NewProbeCache(ttl time.Duration, llmBaseURL, pmaxBin, appAllowed string, appleEnable bool) *ProbeCache {
	return &ProbeCache{
		ttl:         ttl,
		llmBaseURL:  strings.TrimRight(llmBaseURL, "/"),
		pmaxBinPath: pmaxBin,
		appAllowed:  appAllowed,
		appleEnable: appleEnable,
	}
}

func (c *ProbeCache) InvalidateAI() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.aiAt = time.Time{}
}

func (c *ProbeCache) AIStatus(ctx context.Context) map[string]any {
	c.mu.Lock()
	if time.Since(c.aiAt) < c.ttl && c.aiVal != nil {
		val := c.aiVal
		c.mu.Unlock()
		return val
	}
	c.mu.Unlock()

	aiDir := os.Getenv("SECONDBRAIN_AI_DIR")
	uvBin := os.Getenv("SECONDBRAIN_UV_BIN")
	wheel := os.Getenv("SECONDBRAIN_LOCALAI_WHEEL")
	cfg := os.Getenv("SECONDBRAIN_LOCALAI_CONFIG")
	guidedAvailable := aiDir != "" && uvBin != "" && wheel != "" && cfg != ""

	healthURL := "http://127.0.0.1:8080/health"
	if c.llmBaseURL != "" {
		base := strings.TrimSuffix(c.llmBaseURL, "/v1")
		healthURL = base + "/health"
	}
	reqCtx, cancel := context.WithTimeout(ctx, 800*time.Millisecond)
	defer cancel()

	online := false
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, healthURL, nil)
	if err == nil {
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			online = resp.StatusCode == http.StatusOK
		}
	}

	phase := "unavailable"
	if guidedAvailable {
		venvPy := filepath.Join(aiDir, "venv", "bin", "python")
		if _, err := os.Stat(venvPy); err == nil {
			phase = "ready"
		} else {
			phase = "not_installed"
		}
	} else if online {
		phase = "ready"
	}

	res := map[string]any{
		"available":     guidedAvailable,
		"phase":         phase,
		"server_online": online,
	}

	c.mu.Lock()
	c.aiVal = res
	c.aiAt = time.Now()
	c.mu.Unlock()
	return res
}

func ResolvePmaxBin(configured string) string {
	candidates := []string{configured}
	if p, err := exec.LookPath("pmax"); err == nil {
		candidates = append(candidates, p)
	}
	if home, err := os.UserHomeDir(); err == nil {
		candidates = append(candidates, filepath.Join(home, ".local", "bin", "pmax"))
	}
	for _, cand := range candidates {
		if cand == "" {
			continue
		}
		if info, err := os.Stat(cand); err == nil && !info.IsDir() {
			return cand
		}
	}
	return ""
}

func (c *ProbeCache) PmaxStatus(ctx context.Context) map[string]any {
	c.mu.Lock()
	if time.Since(c.pmaxAt) < c.ttl && c.pmaxVal != nil {
		val := c.pmaxVal
		c.mu.Unlock()
		return val
	}
	c.mu.Unlock()

	bin := ResolvePmaxBin(c.pmaxBinPath)
	var res map[string]any
	if bin == "" {
		res = map[string]any{"available": false, "error": "pmax binary not found"}
	} else {
		execCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		cmd := exec.CommandContext(execCtx, bin, "status", "--json")
		out, err := cmd.Output()
		if err != nil {
			res = map[string]any{"available": false, "error": err.Error()}
		} else {
			var parsed map[string]any
			if jerr := json.Unmarshal(out, &parsed); jerr != nil {
				res = map[string]any{"available": false, "error": "pmax returned invalid JSON"}
			} else {
				parsed["available"] = true
				res = parsed
			}
		}
	}

	c.mu.Lock()
	c.pmaxVal = res
	c.pmaxAt = time.Now()
	c.mu.Unlock()
	return res
}

func (c *ProbeCache) AppCliStatus() AppCliStatus {
	c.mu.Lock()
	if time.Since(c.appCliAt) < c.ttl && c.appCliVal.Apps != nil {
		val := c.appCliVal
		c.mu.Unlock()
		return val
	}
	c.mu.Unlock()

	raw := c.appAllowed
	if env := os.Getenv("APP_CLI_ALLOWED"); env != "" {
		raw = env
	}
	parts := strings.Split(raw, ",")
	apps := make([]AppCliItemInfo, 0)
	for _, p := range parts {
		name := strings.TrimSpace(p)
		if name == "" || !appNameRe.MatchString(name) {
			continue
		}
		_, err := exec.LookPath("cli-anything-" + name)
		apps = append(apps, AppCliItemInfo{
			Name:      name,
			Installed: err == nil,
		})
	}
	res := AppCliStatus{
		Enabled: len(apps) > 0,
		Apps:    apps,
	}

	c.mu.Lock()
	c.appCliVal = res
	c.appCliAt = time.Now()
	c.mu.Unlock()
	return res
}

func FetchActivityFeed(ctx context.Context, db *pgxpool.Pool, user *User, limit int, before *time.Time) ([]ActivityItem, error) {
	if limit < 1 {
		limit = 30
	}
	if limit > 100 {
		limit = 100
	}

	var (
		audits []ActivityItem
		execs  []ActivityItem
	)
	g, gctx := errgroup.WithContext(ctx)

	g.Go(func() error {
		q := `
			SELECT created_at, actor, action, COALESCE(object_type, ''), COALESCE(object_id, ''), detail
			FROM audit_logs
			WHERE user_id = $1::uuid
		`
		args := []any{user.ID}
		if before != nil {
			q += ` AND created_at < $2 ORDER BY created_at DESC LIMIT $3`
			args = append(args, *before, limit)
		} else {
			q += ` ORDER BY created_at DESC LIMIT $2`
			args = append(args, limit)
		}
		rows, err := db.Query(gctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var (
				at                  time.Time
				actor, action       string
				objType, objID      string
				detailBytes         []byte
				detailMap           map[string]any
			)
			if err := rows.Scan(&at, &actor, &action, &objType, &objID, &detailBytes); err != nil {
				return err
			}
			if len(detailBytes) > 0 {
				_ = json.Unmarshal(detailBytes, &detailMap)
			}
			var tVal, idVal any
			if objType != "" {
				tVal = objType
			}
			if objID != "" {
				idVal = objID
			}
			audits = append(audits, ActivityItem{
				Kind:   "audit",
				At:     at,
				Actor:  actor,
				Action: action,
				Object: map[string]any{"type": tVal, "id": idVal},
				Detail: detailMap,
			})
		}
		return rows.Err()
	})

	g.Go(func() error {
		q := `
			SELECT created_at, status, proposal_id::text, result, error
			FROM action_executions
			WHERE user_id = $1::uuid
		`
		args := []any{user.ID}
		if before != nil {
			q += ` AND created_at < $2 ORDER BY created_at DESC LIMIT $3`
			args = append(args, *before, limit)
		} else {
			q += ` ORDER BY created_at DESC LIMIT $2`
			args = append(args, limit)
		}
		rows, err := db.Query(gctx, q, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var (
				at          time.Time
				status      string
				proposalID  string
				resultBytes []byte
				errStr      *string
				resultMap   any
			)
			if err := rows.Scan(&at, &status, &proposalID, &resultBytes, &errStr); err != nil {
				return err
			}
			if len(resultBytes) > 0 {
				_ = json.Unmarshal(resultBytes, &resultMap)
			}
			execs = append(execs, ActivityItem{
				Kind:   "execution",
				At:     at,
				Actor:  "system",
				Action: fmt.Sprintf("proposal.execute.%s", status),
				Object: map[string]any{"type": "proposal", "id": proposalID},
				Detail: map[string]any{"result": resultMap, "error": errStr},
			})
		}
		return rows.Err()
	})

	if err := g.Wait(); err != nil {
		return nil, err
	}

	merged := append(audits, execs...)
	sort.Slice(merged, func(i, j int) bool {
		return merged[i].At.After(merged[j].At)
	})
	if len(merged) > limit {
		merged = merged[:limit]
	}
	if merged == nil {
		merged = []ActivityItem{}
	}
	return merged, nil
}
