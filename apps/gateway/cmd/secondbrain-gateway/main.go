package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/sync/errgroup"

	"secondbrain/gateway/internal/control"
)

type Server struct {
	db             *pgxpool.Pool
	probes         *control.ProbeCache
	proxy          *httputil.ReverseProxy
	allowedOrigins []string
	pmaxBin        string
	appleEnabled   bool
	webDistDir     string
}

func loadDotEnv(path string) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	scanner := bufio.NewScanner(f)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.Trim(strings.TrimSpace(v), `"'`)
		if os.Getenv(k) == "" {
			_ = os.Setenv(k, v)
		}
	}
}

func normalizePostgresURL(raw string) string {
	if raw == "" {
		return "postgres://secondbrain:secondbrain@127.0.0.1:5433/secondbrain"
	}
	raw = strings.Replace(raw, "postgresql+psycopg://", "postgres://", 1)
	raw = strings.Replace(raw, "postgresql://", "postgres://", 1)
	return raw
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, detail string) {
	writeJSON(w, status, map[string]string{"detail": detail})
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]string{
		"status": "ok",
		"engine": "go-gateway",
	})
}

func (s *Server) handleReadyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()

	var (
		dbOK      bool
		dbDetail  = "ok"
		llmOK     *bool
		llmDetail = "unreachable (optional — ingestion will retry)"
	)
	g, gctx := errgroup.WithContext(ctx)
	g.Go(func() error {
		if s.db == nil {
			dbOK = false
			dbDetail = "no database pool"
			return nil
		}
		if err := s.db.Ping(gctx); err != nil {
			dbOK = false
			dbDetail = "unreachable"
			return nil
		}
		dbOK = true
		return nil
	})
	g.Go(func() error {
		ai := s.probes.AIStatus(gctx)
		if online, _ := ai["server_online"].(bool); online {
			t := true
			llmOK = &t
			llmDetail = "ok"
		}
		return nil
	})
	_ = g.Wait()

	status := http.StatusOK
	state := "ready"
	if !dbOK {
		status = http.StatusServiceUnavailable
		state = "degraded"
	}
	writeJSON(w, status, map[string]any{
		"status": state,
		"engine": "go-gateway",
		"components": map[string]any{
			"database": map[string]any{"ok": dbOK, "detail": dbDetail},
			"llm":      map[string]any{"ok": llmOK, "detail": llmDetail},
		},
	})
}

func (s *Server) handleSystemStatus(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()

	user, err := control.AuthenticateRequest(ctx, s.db, r)
	if err != nil {
		if errors.Is(err, control.ErrUnauthenticated) {
			writeError(w, http.StatusUnauthorized, "Not authenticated")
			return
		}
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	var (
		jobs             = make(map[string]int)
		runs             = make([]control.RecentRun, 0)
		integrations     = make([]control.IntegrationItem, 0)
		pendingProposals int
		load             control.SystemLoad
		aiStatus         map[string]any
		pmaxStatus       map[string]any
		appClis          any
	)

	g, gctx := errgroup.WithContext(ctx)

	g.Go(func() error {
		rows, err := s.db.Query(gctx, `
			SELECT status::text, COUNT(*)::int
			FROM jobs
			WHERE user_id = $1::uuid
			GROUP BY status
		`, user.ID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var st string
			var cnt int
			if err := rows.Scan(&st, &cnt); err != nil {
				return err
			}
			jobs[st] = cnt
		}
		return rows.Err()
	})

	g.Go(func() error {
		rows, err := s.db.Query(gctx, `
			SELECT agent, purpose, model, status, latency_ms, error, created_at
			FROM agent_runs
			WHERE user_id = $1::uuid
			ORDER BY created_at DESC
			LIMIT 10
		`, user.ID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var rr control.RecentRun
			if err := rows.Scan(&rr.Agent, &rr.Purpose, &rr.Model, &rr.Status, &rr.LatencyMs, &rr.Error, &rr.At); err != nil {
				return err
			}
			runs = append(runs, rr)
		}
		return rows.Err()
	})

	g.Go(func() error {
		rows, err := s.db.Query(gctx, `
			SELECT provider, status, last_synced_at
			FROM integrations
			WHERE user_id = $1::uuid
		`, user.ID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var it control.IntegrationItem
			if err := rows.Scan(&it.Provider, &it.Status, &it.LastSyncedAt); err != nil {
				return err
			}
			integrations = append(integrations, it)
		}
		return rows.Err()
	})

	g.Go(func() error {
		return s.db.QueryRow(gctx, `
			SELECT COUNT(*)::int
			FROM action_proposals
			WHERE user_id = $1::uuid AND status = 'pending'
		`, user.ID).Scan(&pendingProposals)
	})

	g.Go(func() error {
		var lerr error
		load, lerr = control.ComputeBookedLoad(gctx, s.db, user)
		return lerr
	})

	g.Go(func() error {
		aiStatus = s.probes.AIStatus(gctx)
		return nil
	})

	g.Go(func() error {
		if user.IsOwner {
			pmaxStatus = s.probes.PmaxStatus(gctx)
			appClis = s.probes.AppCliStatus()
		} else {
			pmaxStatus = map[string]any{"available": false, "error": "owner only"}
			appClis = map[string]any{"enabled": false, "apps": []any{}}
		}
		return nil
	})

	if err := g.Wait(); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}

	if user.IsOwner {
		control.WriteLoadSnapshot(load)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"engine":            "go-gateway",
		"jobs":              jobs,
		"recent_runs":       runs,
		"ai":                aiStatus,
		"integrations":      integrations,
		"pmax":              pmaxStatus,
		"app_clis":          appClis,
		"apple_enabled":     s.appleEnabled || strings.EqualFold(os.Getenv("APPLE_ENABLED"), "true"),
		"pending_proposals": pendingProposals,
		"load":              load,
	})
}

func (s *Server) handleSystemLoad(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	user, err := control.AuthenticateRequest(ctx, s.db, r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "Not authenticated")
		return
	}
	load, err := control.ComputeBookedLoad(ctx, s.db, user)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	if user.IsOwner {
		control.WriteLoadSnapshot(load)
	}
	writeJSON(w, http.StatusOK, load)
}

func (s *Server) handleSystemActivity(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancel()

	user, err := control.AuthenticateRequest(ctx, s.db, r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "Not authenticated")
		return
	}
	limit := 30
	if l := r.URL.Query().Get("limit"); l != "" {
		if parsed, err := strconv.Atoi(l); err == nil && parsed >= 1 && parsed <= 100 {
			limit = parsed
		}
	}
	var before *time.Time
	if b := r.URL.Query().Get("before"); b != "" {
		if t, err := time.Parse(time.RFC3339, b); err == nil {
			before = &t
		}
	}
	items, err := control.FetchActivityFeed(ctx, s.db, user, limit, before)
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) handlePmaxPending(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	user, err := control.AuthenticateRequest(ctx, s.db, r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "Not authenticated")
		return
	}
	if !user.IsOwner {
		writeError(w, http.StatusForbidden, "Only the instance owner can manage file actions")
		return
	}
	res, err := control.PmaxPending(ctx, s.pmaxBin)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, fmt.Sprintf("PMAX unavailable: %v", err))
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handlePmaxDecide(w http.ResponseWriter, r *http.Request, approve bool) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	user, err := control.AuthenticateRequest(ctx, s.db, r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "Not authenticated")
		return
	}
	if !user.IsOwner {
		writeError(w, http.StatusForbidden, "Only the instance owner can manage file actions")
		return
	}
	if err := control.CheckSameOrigin(r, s.allowedOrigins); err != nil {
		writeError(w, http.StatusForbidden, "Cross-origin request refused")
		return
	}

	plan := r.PathValue("plan")
	rowID := r.PathValue("row_id")
	if err := control.PmaxDecideRow(ctx, s.db, user, s.pmaxBin, plan, rowID, approve); err != nil {
		if errors.Is(err, control.ErrPmaxRejected) {
			writeError(w, http.StatusConflict, err.Error())
			return
		}
		writeError(w, http.StatusServiceUnavailable, fmt.Sprintf("PMAX unavailable: %v", err))
		return
	}
	s.probes.InvalidateAI()
	decision := "rejected"
	if approve {
		decision = "approved"
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "decision": decision})
}

func (s *Server) handleAppleReminders(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	user, err := control.AuthenticateRequest(ctx, s.db, r)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "Not authenticated")
		return
	}
	if !user.IsOwner {
		writeError(w, http.StatusForbidden, "Only the instance owner can read this Mac's Reminders/Calendar")
		return
	}
	listName := r.URL.Query().Get("list")
	if listName == "" {
		listName = "Reminders"
	}
	limit := 50
	if l := r.URL.Query().Get("limit"); l != "" {
		if parsed, err := strconv.Atoi(l); err == nil {
			limit = parsed
		}
	}
	items, err := control.ListAppleReminders(ctx, s.appleEnabled, listName, limit)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, fmt.Sprintf("Apple unavailable: %v", err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (s *Server) withMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		origin := r.Header.Get("Origin")
		if origin != "" {
			for _, allowed := range s.allowedOrigins {
				if strings.EqualFold(strings.TrimSpace(allowed), origin) {
					w.Header().Set("Access-Control-Allow-Origin", origin)
					w.Header().Set("Access-Control-Allow-Credentials", "true")
					w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
					w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Request-Id")
					w.Header().Set("Access-Control-Expose-Headers", "X-Engine, X-Response-Time-Ms")
					break
				}
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("X-Engine", "go-gateway")
		next.ServeHTTP(w, r)
		elapsedMs := float64(time.Since(start).Microseconds()) / 1000.0
		log.Printf("[go-gateway] %s %s (%.2fms)", r.Method, r.URL.Path, elapsedMs)
	})
}

func main() {
	host := flag.String("host", "127.0.0.1", "Listen host")
	port := flag.Int("port", 8000, "Listen port")
	upstream := flag.String("upstream", "http://127.0.0.1:8001", "Python API upstream URL")
	flag.Parse()

	if envFile := os.Getenv("SECONDBRAIN_ENV_FILE"); envFile != "" {
		loadDotEnv(envFile)
	} else {
		loadDotEnv(".env")
		loadDotEnv("../../.env")
	}

	dbURL := normalizePostgresURL(os.Getenv("DATABASE_URL"))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		log.Printf("[go-gateway] warning: could not create pgx pool: %v", err)
	} else {
		defer pool.Close()
	}

	upstreamURL, err := url.Parse(*upstream)
	if err != nil {
		log.Fatalf("invalid upstream URL %q: %v", *upstream, err)
	}
	proxy := httputil.NewSingleHostReverseProxy(upstreamURL)

	llmBase := os.Getenv("LLM_BASE_URL")
	if llmBase == "" {
		llmBase = "http://127.0.0.1:8080/v1"
	}
	appleEnabled := strings.EqualFold(os.Getenv("APPLE_ENABLED"), "true")
	pmaxBin := os.Getenv("PMAX_BIN")
	appAllowed := os.Getenv("APP_CLI_ALLOWED")

	allowedOrigins := []string{"http://localhost:3000", "http://127.0.0.1:3000"}
	if envOrigins := os.Getenv("FRONTEND_ORIGINS"); envOrigins != "" {
		var parsed []string
		if err := json.Unmarshal([]byte(envOrigins), &parsed); err == nil && len(parsed) > 0 {
			allowedOrigins = parsed
		}
	}

	srv := &Server{
		db:             pool,
		probes:         control.NewProbeCache(2*time.Second, llmBase, pmaxBin, appAllowed, appleEnabled),
		proxy:          proxy,
		allowedOrigins: allowedOrigins,
		pmaxBin:        pmaxBin,
		appleEnabled:   appleEnabled,
		webDistDir:     os.Getenv("WEB_DIST_DIR"),
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", srv.handleHealthz)
	mux.HandleFunc("GET /readyz", srv.handleReadyz)
	mux.HandleFunc("GET /system/status", srv.handleSystemStatus)
	mux.HandleFunc("GET /system/load", srv.handleSystemLoad)
	mux.HandleFunc("GET /system/activity", srv.handleSystemActivity)
	mux.HandleFunc("GET /pmax/pending", srv.handlePmaxPending)
	mux.HandleFunc("POST /pmax/pending/{plan}/{row_id}/approve", func(w http.ResponseWriter, r *http.Request) {
		srv.handlePmaxDecide(w, r, true)
	})
	mux.HandleFunc("POST /pmax/pending/{plan}/{row_id}/reject", func(w http.ResponseWriter, r *http.Request) {
		srv.handlePmaxDecide(w, r, false)
	})
	mux.HandleFunc("GET /apple/reminders", srv.handleAppleReminders)

	// Delegate remaining routes (LLM extraction, upload, auth, proposals, goals, static fallback)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if srv.webDistDir != "" && r.Method == http.MethodGet {
			clean := filepath.Clean(r.URL.Path)
			candidate := filepath.Join(srv.webDistDir, clean)
			if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
				http.ServeFile(w, r, candidate)
				return
			}
			htmlCandidate := filepath.Join(srv.webDistDir, clean, "index.html")
			if info, err := os.Stat(htmlCandidate); err == nil && !info.IsDir() {
				http.ServeFile(w, r, htmlCandidate)
				return
			}
		}
		srv.proxy.ServeHTTP(w, r)
	})

	addr := fmt.Sprintf("%s:%d", *host, *port)
	httpServer := &http.Server{
		Addr:              addr,
		Handler:           srv.withMiddleware(mux),
		ReadHeaderTimeout: 10 * time.Second,
	}

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutCancel()
		_ = httpServer.Shutdown(shutCtx)
	}()

	log.Printf("[go-gateway] listening on http://%s (upstream -> %s)", addr, *upstream)
	if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("[go-gateway] server error: %v", err)
	}
}
