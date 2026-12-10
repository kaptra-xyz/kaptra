package keeper

import (
	"context"
	"errors"
	"fmt"
	"strconv"

	"cosmossdk.io/collections"
	"cosmossdk.io/core/address"
	storetypes "cosmossdk.io/core/store"
	"cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"

	"github.com/kaptra-xyz/kaptra/x/gateway/types"
)

// Keeper mints dollars for deposits operators confirm, burns them for
// withdrawals and keeps the public books (receipts, payout queue, totals).
type Keeper struct {
	cdc          codec.BinaryCodec
	addressCodec address.Codec
	bank         types.BankKeeper
	authority    string

	Schema      collections.Schema
	Params      collections.Item[types.Params]
	Deposits    collections.Map[collections.Pair[string, string], types.Deposit]
	Withdrawals collections.Map[uint64, types.Withdrawal]
	NextID      collections.Sequence
	Stats       collections.Item[types.Stats]
}

func NewKeeper(cdc codec.BinaryCodec, storeService storetypes.KVStoreService, addressCodec address.Codec,
	bank types.BankKeeper, authority string,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		cdc: cdc, addressCodec: addressCodec, bank: bank, authority: authority,
		Params:      collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		Deposits:    collections.NewMap(sb, types.DepositsKey, "deposits", collections.PairKeyCodec(collections.StringKey, collections.StringKey), codec.CollValue[types.Deposit](cdc)),
		Withdrawals: collections.NewMap(sb, types.WithdrawalsKey, "withdrawals", collections.Uint64Key, codec.CollValue[types.Withdrawal](cdc)),
		NextID:      collections.NewSequence(sb, types.NextIDKey, "next_withdrawal_id"),
		Stats:       collections.NewItem(sb, types.StatsKey, "stats", codec.CollValue[types.Stats](cdc)),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

func (k Keeper) GetAuthority() string { return k.authority }

func (k Keeper) stats(ctx context.Context) (types.Stats, error) {
	s, err := k.Stats.Get(ctx)
	if errors.Is(err, collections.ErrNotFound) {
		return types.NewStats(), nil
	}
	return s, err
}

func (k Keeper) operatorParams(ctx context.Context, operator string) (types.Params, error) {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return p, err
	}
	if !p.IsOperator(operator) {
		return p, fmt.Errorf("%w: %s", types.ErrNotOperator, operator)
	}
	return p, nil
}

// ConfirmDeposit credits a transfer that reached the gateway on another chain.
func (k Keeper) ConfirmDeposit(ctx context.Context, msg *types.MsgConfirmDeposit) error {
	p, err := k.operatorParams(ctx, msg.Operator)
	if err != nil {
		return err
	}
	if p.Paused {
		return types.ErrPaused
	}
	if !p.HasChain(msg.Chain) {
		return fmt.Errorf("%w: %q", types.ErrUnknownChain, msg.Chain)
	}
	src, err := types.NormalizeSourceTx(msg.SourceTx)
	if err != nil {
		return err
	}
	if err := types.ValidateText(msg.Reference); err != nil {
		return err
	}
	if msg.Amount.IsNil() || !msg.Amount.IsPositive() {
		return types.ErrInvalidAmount
	}
	if p.MaxDeposit.IsPositive() && msg.Amount.GT(p.MaxDeposit) {
		return fmt.Errorf("%w: %s > %s", types.ErrDepositTooHigh, msg.Amount, p.MaxDeposit)
	}
	to, err := k.addressCodec.StringToBytes(msg.Recipient)
	if err != nil {
		return fmt.Errorf("invalid recipient: %w", err)
	}
	if k.bank.BlockedAddr(to) {
		return fmt.Errorf("recipient %s can not receive funds", msg.Recipient)
	}
	key := collections.Join(msg.Chain, src)
	if has, err := k.Deposits.Has(ctx, key); err != nil {
		return err
	} else if has {
		return fmt.Errorf("%w: %s %s", types.ErrDuplicateDeposit, msg.Chain, src)
	}

	coins := sdk.NewCoins(sdk.NewCoin(p.Denom, msg.Amount))
	if err := k.bank.MintCoins(ctx, types.ModuleName, coins); err != nil {
		return err
	}
	if err := k.bank.SendCoinsFromModuleToAccount(ctx, types.ModuleName, to, coins); err != nil {
		return err
	}
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	d := types.Deposit{
		Chain: msg.Chain, SourceTx: src, Recipient: msg.Recipient, Amount: msg.Amount,
		Reference: msg.Reference, Operator: msg.Operator, Height: sdkCtx.BlockHeight(), Time: sdkCtx.BlockTime().Unix(),
	}
	if err := k.Deposits.Set(ctx, key, d); err != nil {
		return err
	}
	s, err := k.stats(ctx)
	if err != nil {
		return err
	}
	s.Deposited = s.Deposited.Add(msg.Amount)
	s.Deposits++
	if err := k.Stats.Set(ctx, s); err != nil {
		return err
	}
	sdkCtx.EventManager().EmitEvent(sdk.NewEvent("gateway_deposit",
		sdk.NewAttribute("chain", msg.Chain),
		sdk.NewAttribute("source_tx", src),
		sdk.NewAttribute("recipient", msg.Recipient),
		sdk.NewAttribute("amount", coins.String()),
		sdk.NewAttribute("reference", msg.Reference),
	))
	return nil
}

// RequestWithdrawal burns the sender's dollars and queues the payout. The
// gateway never owes more than it received: total withdrawals are capped by
// total deposits (on the test network the faucet hands out the same denom).
func (k Keeper) RequestWithdrawal(ctx context.Context, msg *types.MsgRequestWithdrawal) (uint64, error) {
	p, err := k.Params.Get(ctx)
	if err != nil {
		return 0, err
	}
	if p.Paused {
		return 0, types.ErrPaused
	}
	if !p.HasChain(msg.Chain) {
		return 0, fmt.Errorf("%w: %q", types.ErrUnknownChain, msg.Chain)
	}
	if err := types.ValidateDestination(msg.Chain, msg.Address); err != nil {
		return 0, err
	}
	if msg.Amount.IsNil() || !msg.Amount.IsPositive() {
		return 0, types.ErrInvalidAmount
	}
	if msg.Amount.LT(p.MinWithdrawal) {
		return 0, fmt.Errorf("%w: %s < %s", types.ErrWithdrawalTooLow, msg.Amount, p.MinWithdrawal)
	}
	s, err := k.stats(ctx)
	if err != nil {
		return 0, err
	}
	if avail := s.Deposited.Sub(s.Withdrawn).Sub(s.Pending); msg.Amount.GT(avail) {
		return 0, fmt.Errorf("%w: the gateway can pay out at most %s%s now", types.ErrInvalidAmount, avail, p.Denom)
	}
	from, err := k.addressCodec.StringToBytes(msg.Sender)
	if err != nil {
		return 0, fmt.Errorf("invalid sender: %w", err)
	}
	coins := sdk.NewCoins(sdk.NewCoin(p.Denom, msg.Amount))
	if err := k.bank.SendCoinsFromAccountToModule(ctx, from, types.ModuleName, coins); err != nil {
		return 0, err
	}
	if err := k.bank.BurnCoins(ctx, types.ModuleName, coins); err != nil {
		return 0, err
	}
	id, err := k.NextID.Next(ctx)
	if err != nil {
		return 0, err
	}
	if id == 0 { // the sequence starts at 0; ids start at 1
		if id, err = k.NextID.Next(ctx); err != nil {
			return 0, err
		}
	}
	now := sdk.UnwrapSDKContext(ctx).BlockTime().Unix()
	w := types.Withdrawal{
		Id: id, Sender: msg.Sender, Amount: msg.Amount, Chain: msg.Chain, Address: msg.Address,
		Status: types.WITHDRAWAL_STATUS_PENDING, Created: now, Updated: now,
	}
	if err := k.Withdrawals.Set(ctx, id, w); err != nil {
		return 0, err
	}
	s.Pending = s.Pending.Add(msg.Amount)
	s.Withdrawals++
	if err := k.Stats.Set(ctx, s); err != nil {
		return 0, err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("gateway_withdrawal_requested",
		sdk.NewAttribute("id", strconv.FormatUint(id, 10)),
		sdk.NewAttribute("sender", msg.Sender),
		sdk.NewAttribute("amount", coins.String()),
		sdk.NewAttribute("chain", msg.Chain),
		sdk.NewAttribute("address", msg.Address),
	))
	return id, nil
}

func (k Keeper) pending(ctx context.Context, id uint64) (types.Withdrawal, error) {
	w, err := k.Withdrawals.Get(ctx, id)
	if errors.Is(err, collections.ErrNotFound) {
		return w, fmt.Errorf("%w: %d", types.ErrWithdrawalUnknown, id)
	} else if err != nil {
		return w, err
	}
	if w.Status != types.WITHDRAWAL_STATUS_PENDING {
		return w, fmt.Errorf("%w: %d is %s", types.ErrNotPending, id, w.Status)
	}
	return w, nil
}

// CompleteWithdrawal records the payout transaction.
func (k Keeper) CompleteWithdrawal(ctx context.Context, msg *types.MsgCompleteWithdrawal) error {
	if _, err := k.operatorParams(ctx, msg.Operator); err != nil {
		return err
	}
	tx, err := types.NormalizeSourceTx(msg.DestTx)
	if err != nil {
		return err
	}
	w, err := k.pending(ctx, msg.Id)
	if err != nil {
		return err
	}
	w.Status, w.DestTx, w.Operator = types.WITHDRAWAL_STATUS_COMPLETED, tx, msg.Operator
	w.Updated = sdk.UnwrapSDKContext(ctx).BlockTime().Unix()
	if err := k.Withdrawals.Set(ctx, w.Id, w); err != nil {
		return err
	}
	s, err := k.stats(ctx)
	if err != nil {
		return err
	}
	s.Pending = s.Pending.Sub(w.Amount)
	s.Withdrawn = s.Withdrawn.Add(w.Amount)
	if err := k.Stats.Set(ctx, s); err != nil {
		return err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("gateway_withdrawal_completed",
		sdk.NewAttribute("id", strconv.FormatUint(w.Id, 10)),
		sdk.NewAttribute("dest_tx", tx),
	))
	return nil
}

// RefundWithdrawal mints a queued withdrawal back to its sender.
func (k Keeper) RefundWithdrawal(ctx context.Context, msg *types.MsgRefundWithdrawal) error {
	p, err := k.operatorParams(ctx, msg.Operator)
	if err != nil {
		return err
	}
	if err := types.ValidateText(msg.Note); err != nil {
		return err
	}
	w, err := k.pending(ctx, msg.Id)
	if err != nil {
		return err
	}
	to, err := k.addressCodec.StringToBytes(w.Sender)
	if err != nil {
		return err
	}
	coins := sdk.NewCoins(sdk.NewCoin(p.Denom, w.Amount))
	if err := k.bank.MintCoins(ctx, types.ModuleName, coins); err != nil {
		return err
	}
	if err := k.bank.SendCoinsFromModuleToAccount(ctx, types.ModuleName, to, coins); err != nil {
		return err
	}
	w.Status, w.Note, w.Operator = types.WITHDRAWAL_STATUS_REFUNDED, msg.Note, msg.Operator
	w.Updated = sdk.UnwrapSDKContext(ctx).BlockTime().Unix()
	if err := k.Withdrawals.Set(ctx, w.Id, w); err != nil {
		return err
	}
	s, err := k.stats(ctx)
	if err != nil {
		return err
	}
	s.Pending = s.Pending.Sub(w.Amount)
	if err := k.Stats.Set(ctx, s); err != nil {
		return err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("gateway_withdrawal_refunded",
		sdk.NewAttribute("id", strconv.FormatUint(w.Id, 10)),
		sdk.NewAttribute("note", msg.Note),
	))
	return nil
}

// ensureMetadata gives the dollar a name in wallets if nobody did.
func (k Keeper) ensureMetadata(ctx context.Context, denom string) {
	if _, ok := k.bank.GetDenomMetaData(ctx, denom); ok || denom != types.DefaultDenom {
		return
	}
	k.bank.SetDenomMetaData(ctx, banktypes.Metadata{
		Description: "USD Coin brought to Kaptra through the gateway, backed 1:1 by USDC in the gateway reserve",
		Base:        denom, Display: "usdc", Name: "USD Coin", Symbol: "USDC",
		DenomUnits: []*banktypes.DenomUnit{{Denom: denom, Exponent: 0}, {Denom: "usdc", Exponent: 6}},
	})
}

func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	for _, d := range gs.Deposits {
		if err := k.Deposits.Set(ctx, collections.Join(d.Chain, d.SourceTx), d); err != nil {
			return err
		}
	}
	for _, w := range gs.Withdrawals {
		if err := k.Withdrawals.Set(ctx, w.Id, w); err != nil {
			return err
		}
	}
	next := gs.NextWithdrawalId
	if next == 0 {
		next = 1
	}
	if err := k.NextID.Set(ctx, next); err != nil {
		return err
	}
	st := gs.Stats
	if st.Deposited.IsNil() {
		st = types.NewStats()
	}
	if err := k.Stats.Set(ctx, st); err != nil {
		return err
	}
	k.ensureMetadata(ctx, gs.Params.Denom)
	return nil
}

func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	params, err := k.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	gs := &types.GenesisState{Params: params}
	if err := k.Deposits.Walk(ctx, nil, func(_ collections.Pair[string, string], d types.Deposit) (bool, error) {
		gs.Deposits = append(gs.Deposits, d)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.Withdrawals.Walk(ctx, nil, func(_ uint64, w types.Withdrawal) (bool, error) {
		gs.Withdrawals = append(gs.Withdrawals, w)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if gs.NextWithdrawalId, err = k.NextID.Peek(ctx); err != nil {
		return nil, err
	}
	if gs.Stats, err = k.stats(ctx); err != nil {
		return nil, err
	}
	return gs, nil
}

// Outstanding is what the reserve must hold.
func (k Keeper) Outstanding(ctx context.Context) (math.Int, error) {
	s, err := k.stats(ctx)
	if err != nil {
		return math.Int{}, err
	}
	return s.Outstanding(), nil
}
