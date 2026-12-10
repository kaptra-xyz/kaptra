package keeper

import (
	"context"
	"errors"
	"fmt"

	"cosmossdk.io/collections"
	"cosmossdk.io/core/address"
	storetypes "cosmossdk.io/core/store"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/payments/types"
)

// Keeper settles invoices: it moves the price from the payer to the
// merchant, keeps the protocol fee for the treasury and stores a receipt so
// that no invoice is paid twice.
type Keeper struct {
	cdc          codec.BinaryCodec
	addressCodec address.Codec
	bank         types.BankKeeper
	distr        types.DistrKeeper
	agents       types.AgentKeeper
	authority    string

	Schema   collections.Schema
	Params   collections.Item[types.Params]
	Payments collections.Map[collections.Pair[[]byte, string], types.Payment]
	Stats    collections.Map[[]byte, types.MerchantStats]
}

func NewKeeper(cdc codec.BinaryCodec, storeService storetypes.KVStoreService, addressCodec address.Codec,
	bank types.BankKeeper, distr types.DistrKeeper, agents types.AgentKeeper, authority string,
) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		cdc: cdc, addressCodec: addressCodec, bank: bank, distr: distr, agents: agents, authority: authority,
		Params:   collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		Payments: collections.NewMap(sb, types.PaymentsKey, "payments", collections.PairKeyCodec(collections.BytesKey, collections.StringKey), codec.CollValue[types.Payment](cdc)),
		Stats:    collections.NewMap(sb, types.StatsKey, "stats", collections.BytesKey, codec.CollValue[types.MerchantStats](cdc)),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

func (k Keeper) GetAuthority() string { return k.authority }

// invoice is what both pay messages have in common.
type invoice struct {
	merchant   string
	invoiceID  string
	amount     sdk.Coins
	validUntil int64
}

func (k Keeper) check(ctx context.Context, inv invoice) (sdk.AccAddress, error) {
	m, err := k.addressCodec.StringToBytes(inv.merchant)
	if err != nil {
		return nil, fmt.Errorf("invalid merchant: %w", err)
	}
	if k.bank.BlockedAddr(m) {
		return nil, types.ErrBlockedMerchant
	}
	if err := types.ValidateInvoiceID(inv.invoiceID); err != nil {
		return nil, err
	}
	if !inv.amount.IsValid() || inv.amount.IsZero() {
		return nil, fmt.Errorf("%w: %s", types.ErrInvalidAmount, inv.amount)
	}
	if inv.validUntil != 0 && sdk.UnwrapSDKContext(ctx).BlockTime().Unix() > inv.validUntil {
		return nil, types.ErrInvoiceExpired
	}
	paid, err := k.Payments.Has(ctx, collections.Join([]byte(m), inv.invoiceID))
	if err != nil {
		return nil, err
	}
	if paid {
		return nil, fmt.Errorf("%w: %s", types.ErrAlreadyPaid, inv.invoiceID)
	}
	return m, nil
}

// settle moves the coins and records the receipt.
func (k Keeper) settle(ctx context.Context, from, merchant sdk.AccAddress, inv invoice, agent string) (sdk.Coins, error) {
	if from.Equals(merchant) {
		return nil, types.ErrSelfPayment
	}
	params, err := k.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	fee, net := params.SplitFee(inv.amount)
	if err := k.bank.SendCoins(ctx, from, merchant, net); err != nil {
		return nil, err
	}
	if !fee.IsZero() {
		if err := k.distr.FundCommunityPool(ctx, fee, from); err != nil {
			return nil, err
		}
	}
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	payer, err := k.addressCodec.BytesToString(from)
	if err != nil {
		return nil, err
	}
	p := types.Payment{
		Merchant: inv.merchant, InvoiceId: inv.invoiceID, Payer: payer, Agent: agent,
		Amount: inv.amount, Fee: fee, Height: sdkCtx.BlockHeight(), Time: sdkCtx.BlockTime().Unix(),
	}
	if err := k.Payments.Set(ctx, collections.Join([]byte(merchant), inv.invoiceID), p); err != nil {
		return nil, err
	}
	st, err := k.Stats.Get(ctx, merchant)
	if errors.Is(err, collections.ErrNotFound) {
		st = types.MerchantStats{Merchant: inv.merchant}
	} else if err != nil {
		return nil, err
	}
	st.Payments++
	st.Received = st.Received.Add(net...)
	st.Fees = st.Fees.Add(fee...)
	if err := k.Stats.Set(ctx, merchant, st); err != nil {
		return nil, err
	}
	sdkCtx.EventManager().EmitEvent(sdk.NewEvent("invoice_paid",
		sdk.NewAttribute("merchant", inv.merchant),
		sdk.NewAttribute("invoice_id", inv.invoiceID),
		sdk.NewAttribute("payer", payer),
		sdk.NewAttribute("agent", agent),
		sdk.NewAttribute("amount", inv.amount.String()),
		sdk.NewAttribute("fee", fee.String()),
	))
	return fee, nil
}

// PayInvoice pays from the payer's own account.
func (k Keeper) PayInvoice(ctx context.Context, msg *types.MsgPayInvoice) (sdk.Coins, error) {
	inv := invoice{msg.Merchant, msg.InvoiceId, msg.Amount, msg.ValidUntil}
	m, err := k.check(ctx, inv)
	if err != nil {
		return nil, err
	}
	from, err := k.addressCodec.StringToBytes(msg.Payer)
	if err != nil {
		return nil, fmt.Errorf("invalid payer: %w", err)
	}
	return k.settle(ctx, from, m, inv, "")
}

// AgentPayInvoice pays from the owner's account within the agent's grant.
// The full price (fee included) counts against the agent's budget.
func (k Keeper) AgentPayInvoice(ctx context.Context, msg *types.MsgAgentPayInvoice) (sdk.Coins, error) {
	inv := invoice{msg.Merchant, msg.InvoiceId, msg.Amount, msg.ValidUntil}
	m, err := k.check(ctx, inv)
	if err != nil {
		return nil, err
	}
	owner, err := k.agents.Spend(ctx, msg.Owner, msg.Agent, msg.Merchant, msg.Amount)
	if err != nil {
		return nil, err
	}
	return k.settle(ctx, owner, m, inv, msg.Agent)
}

func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	for _, p := range gs.Payments {
		m, err := k.addressCodec.StringToBytes(p.Merchant)
		if err != nil {
			return err
		}
		if err := k.Payments.Set(ctx, collections.Join(m, p.InvoiceId), p); err != nil {
			return err
		}
	}
	for _, s := range gs.Stats {
		m, err := k.addressCodec.StringToBytes(s.Merchant)
		if err != nil {
			return err
		}
		if err := k.Stats.Set(ctx, m, s); err != nil {
			return err
		}
	}
	return nil
}

func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	params, err := k.Params.Get(ctx)
	if err != nil {
		return nil, err
	}
	gs := &types.GenesisState{Params: params}
	if err := k.Payments.Walk(ctx, nil, func(_ collections.Pair[[]byte, string], p types.Payment) (bool, error) {
		gs.Payments = append(gs.Payments, p)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.Stats.Walk(ctx, nil, func(_ []byte, s types.MerchantStats) (bool, error) {
		gs.Stats = append(gs.Stats, s)
		return false, nil
	}); err != nil {
		return nil, err
	}
	return gs, nil
}
