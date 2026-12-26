package cmd

import (
	"testing"
	"time"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

func TestMonthlyPeriodsCliffThenLinear(t *testing.T) {
	start := time.Date(2027, 11, 1, 0, 0, 0, 0, time.UTC)
	locked := sdk.NewCoin("ukptr", math.NewInt(100_000_000_000_001)) // not divisible by 36
	periods, err := MonthlyPeriods(start, locked, 12, 36)
	if err != nil {
		t.Fatal(err)
	}
	if len(periods) != 36 {
		t.Fatalf("got %d periods", len(periods))
	}
	// first portion vests at the end of month 13 (2028-12-01)
	if got := start.Unix() + periods[0].Length; got != time.Date(2028, 12, 1, 0, 0, 0, 0, time.UTC).Unix() {
		t.Fatalf("first portion at %v", time.Unix(got, 0).UTC())
	}
	end, total := start.Unix(), math.ZeroInt()
	for _, p := range periods {
		end += p.Length
		total = total.Add(p.Amount.AmountOf("ukptr"))
	}
	if end != time.Date(2031, 11, 1, 0, 0, 0, 0, time.UTC).Unix() {
		t.Fatalf("last portion at %v, want 4 years after start", time.Unix(end, 0).UTC())
	}
	if !total.Equal(locked.Amount) {
		t.Fatalf("periods add up to %s, want %s", total, locked.Amount)
	}
}

func TestMonthlyPeriodsRejectsBadInput(t *testing.T) {
	start := time.Now()
	c := sdk.NewCoin("ukptr", math.NewInt(10))
	if _, err := MonthlyPeriods(start, c, 0, 0); err == nil {
		t.Fatal("expected error for 0 months")
	}
	if _, err := MonthlyPeriods(start, c, -1, 1); err == nil {
		t.Fatal("expected error for negative cliff")
	}
}
