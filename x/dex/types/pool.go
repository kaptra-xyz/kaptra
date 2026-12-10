package types

import (
	"fmt"
	"math/big"

	"cosmossdk.io/math"
)

// SortDenoms returns the two denoms in pool order.
func SortDenoms(a, b string) (string, string) {
	if a < b {
		return a, b
	}
	return b, a
}

// Reserves returns the reserves as (in, out) for a swap selling denomIn.
func (p Pool) Reserves(denomIn string) (reserveIn, reserveOut math.Int, denomOut string, err error) {
	switch denomIn {
	case p.DenomA:
		return p.ReserveA, p.ReserveB, p.DenomB, nil
	case p.DenomB:
		return p.ReserveB, p.ReserveA, p.DenomA, nil
	}
	return math.Int{}, math.Int{}, "", fmt.Errorf("pool %d does not trade %s", p.Id, denomIn)
}

// SwapOut is the constant-product output for amountIn, after the fee:
//
//	in' = in * (1 - fee)
//	out = reserveOut * in' / (reserveIn + in')
//
// rounded down, so the pool invariant x*y never decreases.
func SwapOut(reserveIn, reserveOut, amountIn math.Int, fee math.LegacyDec) math.Int {
	// work in 1e18 fixed point to keep full precision of the fee
	feeMul := math.LegacyOneDec().Sub(fee).BigInt() // (1-fee) * 1e18
	inAfterFee := new(big.Int).Mul(amountIn.BigInt(), feeMul)
	num := new(big.Int).Mul(reserveOut.BigInt(), inAfterFee)
	den := new(big.Int).Mul(reserveIn.BigInt(), math.LegacyOneDec().BigInt())
	den.Add(den, inAfterFee)
	if den.Sign() == 0 {
		return math.ZeroInt()
	}
	return math.NewIntFromBigInt(num.Quo(num, den))
}

// SqrtInt is the integer square root, rounded down.
func SqrtInt(x math.Int) math.Int {
	return math.NewIntFromBigInt(new(big.Int).Sqrt(x.BigInt()))
}

// MulDivUp returns ceil(a*b/c).
func MulDivUp(a, b, c math.Int) math.Int {
	num := new(big.Int).Mul(a.BigInt(), b.BigInt())
	q, r := new(big.Int).QuoRem(num, c.BigInt(), new(big.Int))
	if r.Sign() > 0 {
		q.Add(q, big.NewInt(1))
	}
	return math.NewIntFromBigInt(q)
}

// MulDiv returns floor(a*b/c).
func MulDiv(a, b, c math.Int) math.Int {
	num := new(big.Int).Mul(a.BigInt(), b.BigInt())
	return math.NewIntFromBigInt(num.Quo(num, c.BigInt()))
}
