package httpx

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

var validRequestIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,96}$`)

func testLogger(buf *bytes.Buffer) *slog.Logger {
	return slog.New(slog.NewJSONHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

func parseLogLines(t *testing.T, buf *bytes.Buffer) []map[string]any {
	t.Helper()
	var records []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(buf.String()), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var rec map[string]any
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("failed to parse JSON log line %q: %v", line, err)
		}
		records = append(records, rec)
	}
	return records
}

func TestMiddlewareGeneratesAndEchoesValidRequestID(t *testing.T) {
	var logs bytes.Buffer
	mw := Middleware(testLogger(&logs))

	// Valid caller request ID is preserved (with surrounding whitespace trimmed).
	var seenLogger *slog.Logger
	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenLogger = LoggerFrom(r.Context())
		WriteJSON(w, http.StatusCreated, map[string]string{"ok": "yes"})
	}))

	req := httptest.NewRequest(http.MethodGet, "/fx/quote", nil)
	req.Header.Set(HeaderRequestID, "  req-123_abc:4.5  ")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusCreated)
	}
	if got := rec.Header().Get(HeaderRequestID); got != "req-123_abc:4.5" {
		t.Fatalf("X-Request-Id = %q, want %q", got, "req-123_abc:4.5")
	}
	if seenLogger == nil || seenLogger == slog.Default() {
		t.Fatalf("expected request-scoped logger in context")
	}
	records := parseLogLines(t, &logs)
	if len(records) != 1 || records[0]["request_id"] != "req-123_abc:4.5" {
		t.Fatalf("unexpected log records: %+v", records)
	}
	if records[0]["status"] != float64(http.StatusCreated) {
		t.Fatalf("logged status = %v, want %d", records[0]["status"], http.StatusCreated)
	}
}

func TestMiddlewareRejectsInvalidCallerRequestID(t *testing.T) {
	var logs bytes.Buffer
	mw := Middleware(testLogger(&logs))
	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))

	invalidIDs := []string{
		"",
		"   ",
		"bad/slash",
		"has space",
		"newline\r\ninject",
		strings.Repeat("a", 97),
	}

	for _, bad := range invalidIDs {
		req := httptest.NewRequest(http.MethodGet, "/health", nil)
		if bad != "" {
			req.Header.Set(HeaderRequestID, bad)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		got := rec.Header().Get(HeaderRequestID)
		if !validRequestIDPattern.MatchString(got) {
			t.Fatalf("bad=%q produced invalid generated X-Request-Id %q", bad, got)
		}
		if bad != "" && got == strings.TrimSpace(bad) {
			t.Fatalf("invalid caller request id %q was reflected", bad)
		}
	}
}

func TestMiddlewareExtractsCloudTraceWithOrWithoutSpan(t *testing.T) {
	cases := []struct {
		name   string
		header string
		want   string
	}{
		{name: "trace with span and flag", header: "105445aa7843bc8bf206b12000100000/12345;o=1", want: "105445aa7843bc8bf206b12000100000"},
		{name: "trace with flag only", header: "105445aa7843bc8bf206b12000100000;o=1", want: "105445aa7843bc8bf206b12000100000"},
		{name: "trace only", header: "  abcdef123456  ", want: "abcdef123456"},
		{name: "empty header", header: "", want: ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			mw := Middleware(testLogger(&logs))
			handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
			}))

			req := httptest.NewRequest(http.MethodGet, "/trace", nil)
			if tc.header != "" {
				req.Header.Set(headerCloudTrace, tc.header)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			records := parseLogLines(t, &logs)
			if len(records) != 1 {
				t.Fatalf("expected 1 log record, got %d", len(records))
			}
			got, _ := records[0]["logging.googleapis.com/trace"].(string)
			if got != tc.want {
				t.Fatalf("trace = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestMiddlewareRecoversPanicBeforeAndAfterWrite(t *testing.T) {
	t.Run("panic before write emits 500 JSON error", func(t *testing.T) {
		var logs bytes.Buffer
		mw := Middleware(testLogger(&logs))
		handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			panic("boom before write")
		}))

		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/boom", nil))

		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("status = %d, want 500", rec.Code)
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid JSON error body: %v", err)
		}
		if body["error"] != "internal error" {
			t.Fatalf("error = %q, want %q", body["error"], "internal error")
		}
		records := parseLogLines(t, &logs)
		if len(records) != 2 {
			t.Fatalf("expected panic + completion log lines, got %d", len(records))
		}
		if records[1]["status"] != float64(http.StatusInternalServerError) {
			t.Fatalf("logged status = %v, want 500", records[1]["status"])
		}
	})

	t.Run("panic after write keeps committed status", func(t *testing.T) {
		var logs bytes.Buffer
		mw := Middleware(testLogger(&logs))
		handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			WriteJSON(w, http.StatusAccepted, map[string]string{"queued": "true"})
			panic("boom after write")
		}))

		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/boom", nil))

		if rec.Code != http.StatusAccepted {
			t.Fatalf("status = %d, want 202", rec.Code)
		}
		records := parseLogLines(t, &logs)
		if len(records) != 2 {
			t.Fatalf("expected panic + completion log lines, got %d", len(records))
		}
		if records[1]["status"] != float64(http.StatusAccepted) {
			t.Fatalf("logged status = %v, want 202", records[1]["status"])
		}
	})
}

func TestStatusWriterIgnoresDuplicateWriteHeader(t *testing.T) {
	var logs bytes.Buffer
	mw := Middleware(testLogger(&logs))
	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusCreated)
		w.WriteHeader(http.StatusTeapot)
	}))

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/dup", nil))

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201", rec.Code)
	}
	records := parseLogLines(t, &logs)
	if len(records) != 1 || records[0]["status"] != float64(http.StatusCreated) {
		t.Fatalf("logged status = %v, want 201", records[0]["status"])
	}
}

func TestStatusWriterPreservesImplicit200OnWriteThenWriteHeader(t *testing.T) {
	var logs bytes.Buffer
	mw := Middleware(testLogger(&logs))
	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
		w.WriteHeader(http.StatusInternalServerError)
	}))

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/implicit", nil))

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", rec.Code)
	}
	records := parseLogLines(t, &logs)
	if len(records) != 1 || records[0]["status"] != float64(http.StatusOK) {
		t.Fatalf("logged status = %v, want 200", records[0]["status"])
	}
}

func TestWriteJSONFallbackAndWriteError(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteJSON(rec, http.StatusOK, map[string]any{"bad": func() {}})
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "failed to encode response") {
		t.Fatalf("unexpected fallback body: %s", rec.Body.String())
	}

	errRec := httptest.NewRecorder()
	WriteError(errRec, http.StatusBadRequest, "bad query")
	if errRec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", errRec.Code)
	}
	if got := errRec.Header().Get("Content-Type"); !strings.HasPrefix(got, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", got)
	}
	var payload map[string]string
	if err := json.Unmarshal(errRec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("unmarshal error: %v", err)
	}
	if payload["error"] != "bad query" {
		t.Fatalf("error = %q, want %q", payload["error"], "bad query")
	}
}

func TestCloudSeverityAndLoggerFallback(t *testing.T) {
	if LoggerFrom(context.Background()) != slog.Default() {
		t.Fatalf("expected default logger when context has no logger")
	}
	if NewLogger(slog.LevelInfo) == nil {
		t.Fatalf("NewLogger returned nil")
	}

	cases := []struct {
		in   any
		want string
	}{
		{slog.LevelDebug, "DEBUG"},
		{slog.LevelInfo, "INFO"},
		{slog.LevelWarn, "WARNING"},
		{slog.LevelError, "ERROR"},
		{"not-a-level", "DEFAULT"},
	}
	for _, tc := range cases {
		if got := cloudSeverity(tc.in); got != tc.want {
			t.Fatalf("cloudSeverity(%v) = %q, want %q", tc.in, got, tc.want)
		}
	}
}
