package fx

import (
	"bytes"
	"context"
	"io"
	"math"
	"net/http"
	"strings"
	"testing"
	"time"
)

type stubSource struct {
	snapshot SourceSnapshot
	err      error
}

func (s stubSource) Fetch(context.Context) (SourceSnapshot, error) {
	return s.snapshot, s.err
}

type noopWriter struct {
	count int
}

func (w *noopWriter) WriteObject(context.Context, string, []byte, string, string) error {
	w.count++
	return nil
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) Do(req *http.Request) (*http.Response, error) { return f(req) }

func TestCrossRateRejectsNonFiniteAndOverflowingValues(t *testing.T) {
	cases := []struct {
		name  string
		rates map[string]float64
	}{
		{name: "nan source", rates: map[string]float64{"USD": math.NaN(), "JPY": 160}},
		{name: "inf source", rates: map[string]float64{"USD": math.Inf(1), "JPY": 160}},
		{name: "nan target", rates: map[string]float64{"USD": 1.1, "JPY": math.NaN()}},
		{name: "inf target", rates: map[string]float64{"USD": 1.1, "JPY": math.Inf(1)}},
		{name: "overflowing quotient", rates: map[string]float64{"USD": math.SmallestNonzeroFloat64, "JPY": math.MaxFloat64}},
		{name: "underflowing quotient", rates: map[string]float64{"USD": math.MaxFloat64, "JPY": math.SmallestNonzeroFloat64}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := CrossRate(tc.rates, "USD", "JPY")
			if err == nil {
				t.Fatalf("CrossRate returned %v with nil error, want rejection", got)
			}
		})
	}
}

func TestReconcileDropsNonFiniteVotesAndMedianAvoidsOverflow(t *testing.T) {
	rates, _, err := Reconcile([]SourceSnapshot{
		{Source: "a", Rates: map[string]float64{"USD": 1.08, "JPY": math.Inf(1), "CHF": math.NaN()}},
		{Source: "b", Rates: map[string]float64{"USD": 1.082, "JPY": math.Inf(1), "CHF": math.NaN()}},
	}, 2)
	if err != nil {
		t.Fatalf("Reconcile failed: %v", err)
	}
	if _, ok := rates["JPY"]; ok {
		t.Fatalf("infinite JPY votes must not reach quorum: %v", rates["JPY"])
	}
	if _, ok := rates["CHF"]; ok {
		t.Fatalf("NaN CHF votes must not reach quorum: %v", rates["CHF"])
	}
	if got := rates["USD"]; math.Abs(got-1.081) > 1e-9 {
		t.Fatalf("USD = %v, want 1.081", got)
	}

	nearMax := math.MaxFloat64 * 0.75
	gotMedian := median([]float64{nearMax, nearMax})
	if math.IsInf(gotMedian, 0) || math.IsNaN(gotMedian) || gotMedian != nearMax {
		t.Fatalf("median([%g, %g]) = %g, want %g without overflow", nearMax, nearMax, gotMedian, nearMax)
	}
}

func TestGetJSONRejectsOversizedResponseAndDefaultsUseTimeoutClient(t *testing.T) {
	oversized := bytes.Repeat([]byte("a"), maxRatePayloadBytes+64)
	client := roundTripFunc(func(_ *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(bytes.NewReader(oversized)),
		}, nil
	})
	_, err := getJSON(context.Background(), client, "https://example.invalid/rates")
	if err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("getJSON err = %v, want explicit size limit error", err)
	}

	er := NewERAPISource(nil)
	if c, ok := er.Client.(*http.Client); !ok || c == http.DefaultClient || c.Timeout <= 0 {
		t.Fatalf("ERAPISource default client = %#v, want dedicated timeout-bounded *http.Client", er.Client)
	}
	ff := NewFrankfurterSource(nil)
	if c, ok := ff.Client.(*http.Client); !ok || c == http.DefaultClient || c.Timeout <= 0 {
		t.Fatalf("FrankfurterSource default client = %#v, want dedicated timeout-bounded *http.Client", ff.Client)
	}
}

func TestPublishLatestIgnoresNilSourceWithoutPanicking(t *testing.T) {
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	good := func(name string) Source {
		return stubSource{snapshot: SourceSnapshot{
			Source: name,
			Date:   "2026-12-21",
			Rates:  map[string]float64{"USD": 1.08, "JPY": 161.2},
		}}
	}
	writer := &noopWriter{}
	res, err := PublishLatest(context.Background(), []Source{nil, good("er-api"), good("frankfurter")}, writer, PublishConfig{
		MinAgree: 2,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("PublishLatest with nil source failed: %v", err)
	}
	if res.CurrencyCount != 3 {
		t.Fatalf("CurrencyCount = %d, want 3", res.CurrencyCount)
	}
}
