package control

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const CookieName = "sb_session"

var (
	ErrUnauthenticated = errors.New("not authenticated")
	ErrForbidden       = errors.New("forbidden")
)

type User struct {
	ID            string         `json:"id"`
	Email         string         `json:"email"`
	DisplayName   string         `json:"display_name"`
	Timezone      string         `json:"timezone"`
	AutonomyLevel int            `json:"autonomy_level"`
	WorkHours     map[string]any `json:"work_hours"`
	IsOwner       bool           `json:"is_owner"`
}

func HashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func AuthenticateRequest(ctx context.Context, db *pgxpool.Pool, r *http.Request) (*User, error) {
	if db == nil {
		return nil, ErrUnauthenticated
	}
	c, err := r.Cookie(CookieName)
	if err != nil || strings.TrimSpace(c.Value) == "" {
		return nil, ErrUnauthenticated
	}
	tokenHash := HashToken(c.Value)

	var (
		user        User
		expiresAt   time.Time
		workHoursJS []byte
	)
	err = db.QueryRow(ctx, `
		SELECT
			u.id::text,
			u.email,
			u.display_name,
			u.timezone,
			u.autonomy_level,
			u.work_hours,
			s.expires_at,
			(u.id = (SELECT id FROM users ORDER BY created_at, id LIMIT 1)) AS is_owner
		FROM sessions s
		JOIN users u ON u.id = s.user_id
		WHERE s.token_hash = $1
	`, tokenHash).Scan(
		&user.ID,
		&user.Email,
		&user.DisplayName,
		&user.Timezone,
		&user.AutonomyLevel,
		&workHoursJS,
		&expiresAt,
		&user.IsOwner,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUnauthenticated
		}
		return nil, err
	}
	if time.Now().UTC().After(expiresAt) {
		return nil, ErrUnauthenticated
	}
	if len(workHoursJS) > 0 {
		_ = json.Unmarshal(workHoursJS, &user.WorkHours)
	}
	return &user, nil
}

func CheckSameOrigin(r *http.Request, allowedOrigins []string) error {
	origin := r.Header.Get("Origin")
	if origin == "" {
		return nil
	}
	for _, a := range allowedOrigins {
		if strings.EqualFold(strings.TrimSpace(a), origin) {
			return nil
		}
	}
	parsed, err := url.Parse(origin)
	if err != nil || parsed.Host == "" {
		return ErrForbidden
	}
	if strings.EqualFold(parsed.Host, r.Host) {
		return nil
	}
	return ErrForbidden
}
