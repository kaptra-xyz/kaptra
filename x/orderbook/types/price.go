package types

import (
	"fmt"
	"math/big"

	"cosmossdk.io/math"
)

// MaxPrice bounds prices so the book key fits into 32 bytes with room to spare.
var MaxPrice = math.LegacyNewDec(1_000_000_000_000_000_000) // 1e18 quote units per base unit

// PriceKey encodes a price so that byte order is price order: ascending for
// asks, descending for bids (the best price always comes first).
func PriceKey(p math.LegacyDec, side Side) []byte {
	v := new(big.Int).Set(p.BigInt()) // price * 1e18, non-negative
	if side == SIDE_BUY {
		max := new(big.Int).Lsh(big.NewInt(1), 256)
		max.Sub(max, big.NewInt(1))
		v.Sub(max, v)
	}
	out := make([]byte, 32)
	v.FillBytes(out)
	return out
}

// ValidatePrice checks that a price is positive and not above MaxPrice.
func ValidatePrice(p math.LegacyDec) error {
	if p.IsNil() || !p.IsPositive() {
		return fmt.Errorf("%w: price must be positive", ErrInvalidPrice)
	}
	if p.GT(MaxPrice) {
		return fmt.Errorf("%w: price above %s", ErrInvalidPrice, MaxPrice)
	}
	return nil
}

// QuoteFor returns floor(qty * price): what qty base units cost at price.
func QuoteFor(qty math.Int, price math.LegacyDec) math.Int {
	return price.MulInt(qty).TruncateInt()
}

// QuoteForUp returns ceil(qty * price), used to lock a buy order's escrow.
func QuoteForUp(qty math.Int, price math.LegacyDec) math.Int {
	return price.MulInt(qty).Ceil().TruncateInt()
}

// Affordable returns the largest quantity whose cost at price, rounded up,
// fits into escrow.
func Affordable(escrow math.Int, price math.LegacyDec) math.Int {
	return math.LegacyNewDecFromInt(escrow).QuoTruncate(price).TruncateInt()
}
