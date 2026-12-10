package app

import (
	"context"
	"encoding/json"
	"strings"

	"cosmossdk.io/math"

	sdk "github.com/cosmos/cosmos-sdk/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"

	tokenfactorytypes "github.com/kaptra-xyz/kaptra/x/tokenfactory/types"
)

// testCoin is a stand-in for a real coin on the test network. Decimals are
// smaller than on the coin's own chain so that the order book's minimum order
// (min_notional, in raw quote units) stays a few dollars.
type testCoin struct {
	Denom, Symbol, Name string
	Decimals            int
	Supply              int64 // raw units minted to the faucet
}

// TestCoins are listed strongest first: that is their order in the order
// book's quote_denoms, after USDC and before KPTR.
var TestCoins = []testCoin{
	{"tbtc", "BTC", "Bitcoin (test)", 8, 1_000_000_000_000},           // 10,000 BTC
	{"teth", "ETH", "Ether (test)", 9, 100_000_000_000_000},           // 100,000 ETH
	{"tbnb", "BNB", "BNB (test)", 8, 10_000_000_000_000},              // 100,000 BNB
	{"tsol", "SOL", "Solana (test)", 9, 1_000_000_000_000_000},        // 1,000,000 SOL
	{"thype", "HYPE", "Hyperliquid (test)", 8, 1_000_000_000_000_000}, // 10,000,000 HYPE
}

// isTestChain is deliberately narrow: a loose "contains test" would also match
// ids like "kaptra-latest" and mint test coins on a real network.
func isTestChain(id string) bool {
	return strings.HasPrefix(id, "kaptra-testnet-") || strings.HasPrefix(id, "kaptra-local")
}

// addTestCoins never fails the upgrade over bad plan info: it logs and skips.
func (app *KaptraApp) addTestCoins(ctx context.Context, info string) error {
	sctx := sdk.UnwrapSDKContext(ctx)
	log := sctx.Logger().With("upgrade", UpgradeCrossPairs)
	if !isTestChain(sctx.ChainID()) {
		log.Info("not a test network: no test coins")
		return nil
	}
	var in struct {
		Faucet string `json:"faucet"`
	}
	_ = json.Unmarshal([]byte(info), &in)
	faucet, err := sdk.AccAddressFromBech32(in.Faucet)
	if err != nil {
		log.Error("no faucet address in the plan info: test coins not minted", "err", err)
		return nil
	}
	var quotes []string
	for _, c := range TestCoins {
		if _, found := app.BankKeeper.GetDenomMetaData(ctx, c.Denom); !found {
			display := strings.ToLower(c.Symbol)
			app.BankKeeper.SetDenomMetaData(ctx, banktypes.Metadata{
				Description: "Test coin for the test network, not the real " + c.Symbol,
				Base:        c.Denom, Display: display, Name: c.Name, Symbol: c.Symbol,
				DenomUnits: []*banktypes.DenomUnit{{Denom: c.Denom, Exponent: 0}, {Denom: display, Exponent: uint32(c.Decimals)}},
			})
		}
		coins := sdk.NewCoins(sdk.NewCoin(c.Denom, math.NewInt(c.Supply)))
		if err := app.BankKeeper.MintCoins(ctx, tokenfactorytypes.ModuleName, coins); err != nil {
			return err
		}
		if err := app.BankKeeper.SendCoinsFromModuleToAccount(ctx, tokenfactorytypes.ModuleName, faucet, coins); err != nil {
			return err
		}
		quotes = append(quotes, c.Denom)
	}
	p, err := app.OrderbookKeeper.Params.Get(ctx)
	if err != nil {
		return err
	}
	p.QuoteDenoms = mergeQuotes(p.QuoteDenoms, quotes)
	if err := p.Validate(); err != nil {
		log.Error("order book quotes not changed", "err", err)
		return nil
	}
	if err := app.OrderbookKeeper.Params.Set(ctx, p); err != nil {
		return err
	}
	log.Info("test coins added", "faucet", faucet.String(), "quote_denoms", p.QuoteDenoms)
	return nil
}

// mergeQuotes puts the new quotes right after the first (strongest) quote,
// keeping the rest, e.g. [uusdc ukptr] + [tbtc teth] = [uusdc tbtc teth ukptr].
func mergeQuotes(old, add []string) []string {
	seen := map[string]bool{}
	var out []string
	push := func(d string) {
		if !seen[d] {
			seen[d] = true
			out = append(out, d)
		}
	}
	if len(old) > 0 {
		push(old[0])
	}
	for _, d := range add {
		push(d)
	}
	for _, d := range old {
		push(d)
	}
	return out
}
