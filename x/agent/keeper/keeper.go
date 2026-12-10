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

	"github.com/kaptra-xyz/kaptra/x/agent/types"
)

// Keeper stores agent grants and their daily spending.
type Keeper struct {
	cdc          codec.BinaryCodec
	addressCodec address.Codec
	bankKeeper   types.BankKeeper

	Schema collections.Schema
	// Grants: (owner, agent) -> grant
	Grants collections.Map[collections.Pair[[]byte, []byte], types.Grant]
	// AgentIndex: (agent, owner), to list the owners of an agent key
	AgentIndex collections.KeySet[collections.Pair[[]byte, []byte]]
	// Usage: (owner, agent) -> spending of the current day
	Usage collections.Map[collections.Pair[[]byte, []byte], types.DailyUsage]
}

func NewKeeper(cdc codec.BinaryCodec, storeService storetypes.KVStoreService, addressCodec address.Codec, bk types.BankKeeper) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	pair := collections.PairKeyCodec(collections.BytesKey, collections.BytesKey)
	k := Keeper{
		cdc:          cdc,
		addressCodec: addressCodec,
		bankKeeper:   bk,
		Grants:       collections.NewMap(sb, types.GrantsKey, "grants", pair, codec.CollValue[types.Grant](cdc)),
		AgentIndex:   collections.NewKeySet(sb, types.AgentIndexKey, "agent_index", pair),
		Usage:        collections.NewMap(sb, types.UsageKey, "usage", pair, codec.CollValue[types.DailyUsage](cdc)),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

func (k Keeper) addrs(owner, agent string) ([]byte, []byte, error) {
	o, err := k.addressCodec.StringToBytes(owner)
	if err != nil {
		return nil, nil, fmt.Errorf("invalid owner: %w", err)
	}
	a, err := k.addressCodec.StringToBytes(agent)
	if err != nil {
		return nil, nil, fmt.Errorf("invalid agent: %w", err)
	}
	return o, a, nil
}

// SetGrant creates or replaces a grant. Replacing resets today's usage only
// if the owner lowers the limits below it; usage is kept otherwise.
func (k Keeper) SetGrant(ctx context.Context, g types.Grant) error {
	if err := g.ValidateBasic(); err != nil {
		return err
	}
	o, a, err := k.addrs(g.Owner, g.Agent)
	if err != nil {
		return err
	}
	if err := k.Grants.Set(ctx, collections.Join(o, a), g); err != nil {
		return err
	}
	return k.AgentIndex.Set(ctx, collections.Join(a, o))
}

// RemoveGrant deletes a grant and its usage.
func (k Keeper) RemoveGrant(ctx context.Context, owner, agent string) error {
	o, a, err := k.addrs(owner, agent)
	if err != nil {
		return err
	}
	key := collections.Join(o, a)
	has, err := k.Grants.Has(ctx, key)
	if err != nil {
		return err
	}
	if !has {
		return types.ErrNoGrant
	}
	if err := k.Grants.Remove(ctx, key); err != nil {
		return err
	}
	if err := k.Usage.Remove(ctx, key); err != nil {
		return err
	}
	return k.AgentIndex.Remove(ctx, collections.Join(a, o))
}

// GetGrant returns a grant and what was spent under it today.
func (k Keeper) GetGrant(ctx context.Context, owner, agent string) (types.Grant, sdk.Coins, error) {
	o, a, err := k.addrs(owner, agent)
	if err != nil {
		return types.Grant{}, nil, err
	}
	key := collections.Join(o, a)
	g, err := k.Grants.Get(ctx, key)
	if errors.Is(err, collections.ErrNotFound) {
		return types.Grant{}, nil, types.ErrNoGrant
	} else if err != nil {
		return types.Grant{}, nil, err
	}
	spent, err := k.spentToday(ctx, key)
	return g, spent, err
}

func today(ctx context.Context) int64 {
	return sdk.UnwrapSDKContext(ctx).BlockTime().Unix() / types.SecondsPerDay
}

func (k Keeper) spentToday(ctx context.Context, key collections.Pair[[]byte, []byte]) (sdk.Coins, error) {
	u, err := k.Usage.Get(ctx, key)
	if errors.Is(err, collections.ErrNotFound) {
		return sdk.NewCoins(), nil
	} else if err != nil {
		return nil, err
	}
	if u.Day != today(ctx) {
		return sdk.NewCoins(), nil
	}
	return u.Spent, nil
}

// Pay moves funds from the owner to the recipient on behalf of the agent,
// after checking expiry, recipient list, per-payment and daily limits.
// Spend checks that agent may pay amount to recipient from owner's account
// under the owner's grant (expiry, recipient list, per-payment and daily
// limits) and records it in today's usage. It moves no coins: the caller
// does that. It returns the owner's address. Other modules (x/payments) use
// it to pay from an agent's budget.
func (k Keeper) Spend(ctx context.Context, owner, agent, recipient string, amount sdk.Coins) (sdk.AccAddress, error) {
	o, a, err := k.addrs(owner, agent)
	if err != nil {
		return nil, err
	}
	key := collections.Join(o, a)
	g, err := k.Grants.Get(ctx, key)
	if errors.Is(err, collections.ErrNotFound) {
		return nil, types.ErrNoGrant
	} else if err != nil {
		return nil, err
	}
	if g.Expired(sdk.UnwrapSDKContext(ctx).BlockTime().Unix()) {
		return nil, types.ErrExpired
	}
	if !g.RecipientAllowed(recipient) {
		return nil, fmt.Errorf("%w: %s", types.ErrRecipient, recipient)
	}
	spent, err := k.spentToday(ctx, key)
	if err != nil {
		return nil, err
	}
	total, err := g.CheckPayment(amount, spent)
	if err != nil {
		return nil, err
	}
	if err := k.Usage.Set(ctx, key, types.DailyUsage{Day: today(ctx), Spent: total}); err != nil {
		return nil, err
	}
	return o, nil
}

func (k Keeper) Pay(ctx context.Context, msg *types.MsgPay) error {
	to, err := k.addressCodec.StringToBytes(msg.Recipient)
	if err != nil {
		return fmt.Errorf("invalid recipient: %w", err)
	}
	if k.bankKeeper.BlockedAddr(to) {
		return types.ErrBlockedRecipient
	}
	o, err := k.Spend(ctx, msg.Owner, msg.Agent, msg.Recipient, msg.Amount)
	if err != nil {
		return err
	}
	if err := k.bankKeeper.SendCoins(ctx, o, to, msg.Amount); err != nil {
		return err
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent("agent_payment",
		sdk.NewAttribute("owner", msg.Owner),
		sdk.NewAttribute("agent", msg.Agent),
		sdk.NewAttribute("recipient", msg.Recipient),
		sdk.NewAttribute("amount", msg.Amount.String()),
		sdk.NewAttribute("reference", msg.Reference),
	))
	return nil
}

// GrantsByOwner lists an owner's grants.
func (k Keeper) GrantsByOwner(ctx context.Context, owner string) ([]types.Grant, error) {
	o, err := k.addressCodec.StringToBytes(owner)
	if err != nil {
		return nil, err
	}
	out := []types.Grant{}
	rng := collections.NewPrefixedPairRange[[]byte, []byte](o)
	err = k.Grants.Walk(ctx, rng, func(_ collections.Pair[[]byte, []byte], g types.Grant) (bool, error) {
		out = append(out, g)
		return false, nil
	})
	return out, err
}

// GrantsByAgent lists the grants given to an agent key.
func (k Keeper) GrantsByAgent(ctx context.Context, agent string) ([]types.Grant, error) {
	a, err := k.addressCodec.StringToBytes(agent)
	if err != nil {
		return nil, err
	}
	out := []types.Grant{}
	rng := collections.NewPrefixedPairRange[[]byte, []byte](a)
	err = k.AgentIndex.Walk(ctx, rng, func(key collections.Pair[[]byte, []byte]) (bool, error) {
		g, err := k.Grants.Get(ctx, collections.Join(key.K2(), key.K1()))
		if err != nil {
			return true, err
		}
		out = append(out, g)
		return false, nil
	})
	return out, err
}

func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	for _, g := range gs.Grants {
		if err := k.SetGrant(ctx, g); err != nil {
			return err
		}
	}
	return nil
}

func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	gs := types.DefaultGenesis()
	err := k.Grants.Walk(ctx, nil, func(_ collections.Pair[[]byte, []byte], g types.Grant) (bool, error) {
		gs.Grants = append(gs.Grants, g)
		return false, nil
	})
	return gs, err
}
