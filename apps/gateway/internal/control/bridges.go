package control

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	planRe = regexp.MustCompile(`^plan-[A-Za-z0-9._-]+\.tsv$`)
	rowRe  = regexp.MustCompile(`^[0-9a-f]{16}$`)

	ErrPmaxUnavailable  = errors.New("pmax unavailable")
	ErrPmaxRejected     = errors.New("pmax rejected request")
	ErrAppleUnavailable = errors.New("apple integration unavailable")
)

func ValidatePmaxTarget(plan, rowID string) error {
	if !planRe.MatchString(plan) || !rowRe.MatchString(rowID) {
		return fmt.Errorf("%w: invalid plan or row id", ErrPmaxRejected)
	}
	return nil
}

func PmaxPending(ctx context.Context, configuredBin string) (map[string]any, error) {
	bin := ResolvePmaxBin(configuredBin)
	if bin == "" {
		return nil, fmt.Errorf("%w: pmax binary not found", ErrPmaxUnavailable)
	}
	execCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(execCtx, bin, "pending", "--json")
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("%w: %s", ErrPmaxUnavailable, msg)
	}
	var res map[string]any
	if err := json.Unmarshal(out, &res); err != nil {
		return nil, fmt.Errorf("%w: invalid JSON", ErrPmaxUnavailable)
	}
	return res, nil
}

func PmaxDecideRow(ctx context.Context, db *pgxpool.Pool, user *User, configuredBin, plan, rowID string, approve bool) error {
	if err := ValidatePmaxTarget(plan, rowID); err != nil {
		return err
	}
	bin := ResolvePmaxBin(configuredBin)
	if bin == "" {
		return fmt.Errorf("%w: pmax binary not found", ErrPmaxUnavailable)
	}
	subcmd := "reject-one"
	action := "pmax.reject"
	if approve {
		subcmd = "approve-one"
		action = "pmax.approve"
	}
	execCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(execCtx, bin, subcmd, plan, rowID)
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if msg == "" {
			msg = "pmax refused the request"
		}
		return fmt.Errorf("%w: %s", ErrPmaxRejected, msg)
	}

	detail, _ := json.Marshal(map[string]string{"plan": plan})
	_, err = db.Exec(ctx, `
		INSERT INTO audit_logs (user_id, actor, action, object_type, object_id, detail)
		VALUES ($1::uuid, 'user', $2, 'pmax_row', $3, $4::jsonb)
	`, user.ID, action, rowID, string(detail))
	return err
}

const listRemindersAppleScript = `
on run argv
  set listName to item 1 of argv
  set maxN to (item 2 of argv) as integer
  set us to ASCII character 31
  set rsep to ASCII character 30
  set out to ""
  set n to 0
  tell application "Reminders"
    set theList to first list whose name is listName
    repeat with r in (reminders of theList whose completed is false)
      set n to n + 1
      if n > maxN then exit repeat
      set d to ""
      try
        set d to (due date of r) as «class isot» as string
      end try
      set out to out & (id of r) & us & (name of r) & us & d & rsep
    end repeat
  end tell
  return out
end run
`

type AppleReminder struct {
	ID    string  `json:"id"`
	Title string  `json:"title"`
	DueAt *string `json:"due_at"`
}

func ListAppleReminders(ctx context.Context, enabled bool, listName string, limit int) ([]AppleReminder, error) {
	if runtime.GOOS != "darwin" {
		return nil, fmt.Errorf("%w: Apple integrations only work on macOS", ErrAppleUnavailable)
	}
	if !enabled && !strings.EqualFold(os.Getenv("APPLE_ENABLED"), "true") {
		return nil, fmt.Errorf("%w: Apple integrations are off — set APPLE_ENABLED=true", ErrAppleUnavailable)
	}
	if limit < 1 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	if listName == "" {
		listName = "Reminders"
	}
	execCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(execCtx, "osascript", "-e", listRemindersAppleScript, "--", listName, strconv.Itoa(limit))
	out, err := cmd.CombinedOutput()
	if err != nil {
		msg := strings.TrimSpace(string(out))
		if len(msg) > 300 {
			msg = msg[:300]
		}
		if msg == "" {
			msg = err.Error()
		}
		return nil, fmt.Errorf("%w: %s", ErrAppleUnavailable, msg)
	}

	raw := strings.TrimSpace(string(out))
	records := strings.Split(raw, "\x1e")
	items := make([]AppleReminder, 0)
	for _, rec := range records {
		if strings.Trim(rec, "\x1f \n") == "" {
			continue
		}
		fields := strings.Split(rec, "\x1f")
		if len(fields) < 2 {
			continue
		}
		var due *string
		if len(fields) >= 3 && strings.TrimSpace(fields[2]) != "" {
			d := strings.TrimSpace(fields[2])
			due = &d
		}
		items = append(items, AppleReminder{
			ID:    fields[0],
			Title: fields[1],
			DueAt: due,
		})
	}
	return items, nil
}
