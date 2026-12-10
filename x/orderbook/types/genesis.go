package types

import "fmt"

// DefaultGenesis returns the default genesis state.
func DefaultGenesis() *GenesisState {
	return &GenesisState{Params: DefaultParams(), NextOrderId: 1, NextStopId: 1}
}

// Validate performs basic genesis state validation.
func (gs GenesisState) Validate() error {
	if err := gs.Params.Validate(); err != nil {
		return err
	}
	seen := map[uint64]bool{}
	for _, o := range gs.Orders {
		if o.Id == 0 || o.Id >= gs.NextOrderId {
			return fmt.Errorf("order id %d out of range (next %d)", o.Id, gs.NextOrderId)
		}
		if seen[o.Id] {
			return fmt.Errorf("duplicate order %d", o.Id)
		}
		seen[o.Id] = true
		if o.Side != SIDE_BUY && o.Side != SIDE_SELL {
			return fmt.Errorf("order %d: bad side", o.Id)
		}
		if err := ValidatePrice(o.Price); err != nil {
			return fmt.Errorf("order %d: %w", o.Id, err)
		}
		if !o.Remaining.IsPositive() || o.Remaining.GT(o.Quantity) || o.Escrow.IsNegative() {
			return fmt.Errorf("order %d: bad amounts", o.Id)
		}
	}
	next := gs.NextStopId
	if next == 0 {
		next = 1 // genesis files from before stop orders
	}
	seenStop := map[uint64]bool{}
	for _, o := range gs.StopOrders {
		if o.Id == 0 || o.Id >= next {
			return fmt.Errorf("stop order id %d out of range (next %d)", o.Id, next)
		}
		if seenStop[o.Id] {
			return fmt.Errorf("duplicate stop order %d", o.Id)
		}
		seenStop[o.Id] = true
		if o.Side != SIDE_BUY && o.Side != SIDE_SELL {
			return fmt.Errorf("stop order %d: bad side", o.Id)
		}
		if err := ValidatePrice(o.TriggerPrice); err != nil {
			return fmt.Errorf("stop order %d trigger: %w", o.Id, err)
		}
		if err := ValidatePrice(o.LimitPrice); err != nil {
			return fmt.Errorf("stop order %d limit: %w", o.Id, err)
		}
		if !o.Quantity.IsPositive() || o.Escrow.IsNegative() {
			return fmt.Errorf("stop order %d: bad amounts", o.Id)
		}
	}
	if gs.NextOrderId == 0 {
		return fmt.Errorf("next_order_id must start at 1")
	}
	return nil
}
