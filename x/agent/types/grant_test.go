package types_test

import (
	"testing"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/agent/types"
)

func coins(s string) sdk.Coins {
	c, err := sdk.ParseCoinsNormalized(s)
	if err != nil {
		panic(err)
	}
	return c
}

func TestCheckPayment(t *testing.T) {
	g := types.Grant{PerPaymentLimit: coins("30ukptr"), DailyLimit: coins("100ukptr,50uusdc")}

	total, err := g.CheckPayment(coins("20ukptr"), sdk.NewCoins())
	if err != nil || !total.Equal(coins("20ukptr")) {
		t.Fatalf("20 within limits: %v %s", err, total)
	}
	if _, err := g.CheckPayment(coins("40ukptr"), sdk.NewCoins()); err == nil {
		t.Fatal("40 > per-payment 30 must fail")
	}
	if _, err := g.CheckPayment(coins("30ukptr"), coins("80ukptr")); err == nil {
		t.Fatal("80 + 30 > daily 100 must fail")
	}
	if _, err := g.CheckPayment(coins("5uusdc"), sdk.NewCoins()); err == nil {
		t.Fatal("uusdc is not in the per-payment limit, so it must fail")
	}
	noPer := types.Grant{DailyLimit: coins("100ukptr")}
	if _, err := noPer.CheckPayment(coins("1uother"), sdk.NewCoins()); err == nil {
		t.Fatal("a denom outside the daily limit must fail")
	}
	if _, err := noPer.CheckPayment(sdk.Coins{sdk.Coin{Denom: "ukptr", Amount: math.ZeroInt()}}, sdk.NewCoins()); err == nil {
		t.Fatal("zero amount must fail")
	}
}

func TestRecipientsAndExpiry(t *testing.T) {
	g := types.Grant{AllowedRecipients: []string{"a"}, ExpiresAt: 100}
	if !g.RecipientAllowed("a") || g.RecipientAllowed("b") {
		t.Fatal("recipient list not respected")
	}
	if g.Expired(99) || !g.Expired(100) {
		t.Fatal("expiry not respected")
	}
	if (types.Grant{}).Expired(1 << 40) {
		t.Fatal("0 means never")
	}
}
