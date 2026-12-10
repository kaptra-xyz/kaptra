package types

import (
	"fmt"

	sdk "github.com/cosmos/cosmos-sdk/types"
)

func DefaultParams() Params { return Params{FeeBps: DefaultFeeBps} }

func (p Params) Validate() error {
	if p.FeeBps > MaxFeeBps {
		return fmt.Errorf("fee_bps %d is above the maximum %d", p.FeeBps, MaxFeeBps)
	}
	return nil
}

// SplitFee returns the protocol fee of amount (rounded down, per coin) and
// what is left for the merchant.
func (p Params) SplitFee(amount sdk.Coins) (fee, net sdk.Coins) {
	fee = sdk.NewCoins()
	for _, c := range amount {
		f := c.Amount.MulRaw(int64(p.FeeBps)).QuoRaw(10000)
		if f.IsPositive() {
			fee = fee.Add(sdk.NewCoin(c.Denom, f))
		}
	}
	return fee, amount.Sub(fee...)
}

// ValidateInvoiceID allows 1..128 printable ASCII characters.
func ValidateInvoiceID(id string) error {
	if len(id) == 0 || len(id) > MaxInvoiceIDLen {
		return fmt.Errorf("%w: length must be 1..%d", ErrInvalidInvoiceID, MaxInvoiceIDLen)
	}
	for _, r := range id {
		if r < 0x21 || r > 0x7e {
			return fmt.Errorf("%w: only printable ASCII without spaces", ErrInvalidInvoiceID)
		}
	}
	return nil
}

func DefaultGenesis() *GenesisState { return &GenesisState{Params: DefaultParams()} }

func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, p := range gs.Payments {
		k := p.Merchant + "/" + p.InvoiceId
		if seen[k] {
			return fmt.Errorf("duplicate payment %s", k)
		}
		seen[k] = true
	}
	return nil
}
