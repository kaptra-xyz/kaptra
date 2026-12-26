// Package keeper holds the state of x/guard: guards, transfers that wait for
// their release time, and at most one waiting change per account.
package keeper

import (
	"context"
	"errors"
	"fmt"

	"cosmossdk.io/collections"
	storetypes "cosmossdk.io/core/store"
	"cosmossdk.io/log"

	"github.com/cosmos/cosmos-sdk/codec"
	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"

	"github.com/kaptra-xyz/kaptra/x/guard/types"
)

type Keeper struct {
	cdc  codec.BinaryCodec
	ak   types.AccountKeeper
	bank types.BankKeeper

	Schema        collections.Schema
	Guards        collections.Map[sdk.AccAddress, types.Guard]
	Transfers     collections.Map[uint64, types.PendingTransfer]
	TransferQueue collections.KeySet[collections.Pair[int64, uint64]]
	ByOwner       collections.KeySet[collections.Pair[sdk.AccAddress, uint64]]
	Changes       collections.Map[sdk.AccAddress, types.PendingChange]
	ChangeQueue   collections.KeySet[collections.Pair[int64, sdk.AccAddress]]
	ByGuardian    collections.KeySet[collections.Pair[sdk.AccAddress, sdk.AccAddress]]
	// receiver -> waiting transfers to it
	ByReceiver collections.KeySet[collections.Pair[sdk.AccAddress, uint64]]
	// confirmer (second key) -> accounts it confirms for
	ByConfirmer collections.KeySet[collections.Pair[sdk.AccAddress, sdk.AccAddress]]
	// accounts that refuse protected transfers
	RefuseProtected collections.KeySet[sdk.AccAddress]
	// Exits: removals of the guard asked without the second key, next to the
	// ordinary change; only the owner can cancel them
	Exits     collections.Map[sdk.AccAddress, types.PendingChange]
	ExitQueue collections.KeySet[collections.Pair[int64, sdk.AccAddress]]
	// the last block a guarded account paid fees in, and for how much gas
	FeeHeight collections.Map[sdk.AccAddress, int64]
	FeeGas    collections.Map[sdk.AccAddress, uint64]
	// NextID numbers transfers and changes
	NextID collections.Sequence
}

func NewKeeper(cdc codec.BinaryCodec, storeService storetypes.KVStoreService, ak types.AccountKeeper, bank types.BankKeeper) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	k := Keeper{
		cdc: cdc, ak: ak, bank: bank,
		Guards:          collections.NewMap(sb, types.GuardsKey, "guards", sdk.AccAddressKey, codec.CollValue[types.Guard](cdc)),
		Transfers:       collections.NewMap(sb, types.TransfersKey, "transfers", collections.Uint64Key, codec.CollValue[types.PendingTransfer](cdc)),
		TransferQueue:   collections.NewKeySet(sb, types.TransferQueueKey, "transfer_queue", collections.PairKeyCodec(collections.Int64Key, collections.Uint64Key)),
		ByOwner:         collections.NewKeySet(sb, types.OwnerTransfers, "by_owner", collections.PairKeyCodec(sdk.AccAddressKey, collections.Uint64Key)),
		Changes:         collections.NewMap(sb, types.ChangesKey, "changes", sdk.AccAddressKey, codec.CollValue[types.PendingChange](cdc)),
		ChangeQueue:     collections.NewKeySet(sb, types.ChangeQueueKey, "change_queue", collections.PairKeyCodec(collections.Int64Key, sdk.AccAddressKey)),
		ByGuardian:      collections.NewKeySet(sb, types.GuardianIndexKey, "by_guardian", collections.PairKeyCodec(sdk.AccAddressKey, sdk.AccAddressKey)),
		ByReceiver:      collections.NewKeySet(sb, types.ReceiverIndexKey, "by_receiver", collections.PairKeyCodec(sdk.AccAddressKey, collections.Uint64Key)),
		ByConfirmer:     collections.NewKeySet(sb, types.ConfirmerIndex, "by_confirmer", collections.PairKeyCodec(sdk.AccAddressKey, sdk.AccAddressKey)),
		RefuseProtected: collections.NewKeySet(sb, types.RefuseKey, "refuse_protected", sdk.AccAddressKey),
		Exits:           collections.NewMap(sb, types.ExitsKey, "exits", sdk.AccAddressKey, codec.CollValue[types.PendingChange](cdc)),
		ExitQueue:       collections.NewKeySet(sb, types.ExitQueueKey, "exit_queue", collections.PairKeyCodec(collections.Int64Key, sdk.AccAddressKey)),
		FeeHeight:       collections.NewMap(sb, types.FeeHeightKey, "fee_height", sdk.AccAddressKey, collections.Int64Value),
		FeeGas:          collections.NewMap(sb, types.FeeGasKey, "fee_gas", sdk.AccAddressKey, collections.Uint64Value),
		NextID:          collections.NewSequence(sb, types.NextTransferKey, "next_id"),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

func (k Keeper) logger(ctx context.Context) log.Logger {
	return sdk.UnwrapSDKContext(ctx).Logger().With("module", "x/"+types.ModuleName)
}

func now(ctx context.Context) int64 { return sdk.UnwrapSDKContext(ctx).BlockTime().Unix() }

// IsGuarded tells whether an account has a guard.
func (k Keeper) IsGuarded(ctx context.Context, addr sdk.AccAddress) bool {
	ok, err := k.Guards.Has(ctx, addr)
	return err == nil && ok
}

// SendRestriction is added to the bank keeper: coins leave a guarded account
// only into the guard module (a waiting transfer) or the fee collector
// (transaction fees, which the ante handler limits for a guarded account, see
// UseFeeGas). Everything else, whoever asks (exchange orders, agent
// grants, authz), is refused, so a stolen key cannot empty the account
// without the delay.
func (k Keeper) SendRestriction(ctx context.Context, from, to sdk.AccAddress, amt sdk.Coins) (sdk.AccAddress, error) {
	if !k.IsGuarded(ctx, from) {
		return to, nil
	}
	if to.Equals(k.ak.GetModuleAddress(types.ModuleName)) || to.Equals(k.ak.GetModuleAddress(authtypes.FeeCollectorName)) {
		return to, nil
	}
	return to, fmt.Errorf("%w: %s can only send through a waiting transfer (kaptrad tx guard send), which the owner can cancel", types.ErrGuarded, from)
}

// UseFeeGas counts the gas a guarded account pays for in this block and
// refuses more than MaxFeeGasPerBlock.
func (k Keeper) UseFeeGas(ctx context.Context, payer sdk.AccAddress, gas uint64) error {
	h, used := sdk.UnwrapSDKContext(ctx).BlockHeight(), uint64(0)
	if last, err := k.FeeHeight.Get(ctx, payer); err == nil && last == h {
		if used, err = k.FeeGas.Get(ctx, payer); err != nil {
			return err
		}
	} else if err != nil && !errors.Is(err, collections.ErrNotFound) {
		return err
	}
	if gas > types.MaxFeeGasPerBlock || used > types.MaxFeeGasPerBlock-gas {
		return types.ErrGuarded.Wrapf("%s pays for at most %d gas per block (%d used, %d asked); lower the gas limit or send in the next block",
			payer, types.MaxFeeGasPerBlock, used, gas)
	}
	if err := k.FeeHeight.Set(ctx, payer, h); err != nil {
		return err
	}
	return k.FeeGas.Set(ctx, payer, used+gas)
}

func (k Keeper) unindexGuard(ctx context.Context, owner sdk.AccAddress, old types.Guard) error {
	if old.Guardian != "" {
		if err := k.ByGuardian.Remove(ctx, collections.Join(sdk.MustAccAddressFromBech32(old.Guardian), owner)); err != nil {
			return err
		}
	}
	if old.Confirmer != "" {
		if err := k.ByConfirmer.Remove(ctx, collections.Join(sdk.MustAccAddressFromBech32(old.Confirmer), owner)); err != nil {
			return err
		}
	}
	return nil
}

func (k Keeper) setGuard(ctx context.Context, owner sdk.AccAddress, g types.Guard) error {
	if old, err := k.Guards.Get(ctx, owner); err == nil {
		if err := k.unindexGuard(ctx, owner, old); err != nil {
			return err
		}
	}
	if g.Guardian != "" {
		if err := k.ByGuardian.Set(ctx, collections.Join(sdk.MustAccAddressFromBech32(g.Guardian), owner)); err != nil {
			return err
		}
	}
	if g.Confirmer != "" {
		if err := k.ByConfirmer.Set(ctx, collections.Join(sdk.MustAccAddressFromBech32(g.Confirmer), owner)); err != nil {
			return err
		}
	}
	return k.Guards.Set(ctx, owner, g)
}

func (k Keeper) removeGuard(ctx context.Context, owner sdk.AccAddress) error {
	old, err := k.Guards.Get(ctx, owner)
	if err != nil {
		return nil
	}
	if err := k.unindexGuard(ctx, owner, old); err != nil {
		return err
	}
	if err := k.FeeHeight.Remove(ctx, owner); err != nil {
		return err
	}
	if err := k.FeeGas.Remove(ctx, owner); err != nil {
		return err
	}
	if err := k.dropExit(ctx, owner); err != nil {
		return err
	}
	return k.Guards.Remove(ctx, owner)
}

// addExit stores a waiting removal without the second key.
func (k Keeper) addExit(ctx context.Context, owner sdk.AccAddress, c types.PendingChange) error {
	if ok, err := k.Exits.Has(ctx, owner); err != nil {
		return err
	} else if ok {
		return types.ErrPendingChange.Wrap("this removal is already waiting")
	}
	if err := k.Exits.Set(ctx, owner, c); err != nil {
		return err
	}
	return k.ExitQueue.Set(ctx, collections.Join(c.ApplyAt, owner))
}

// dropExit forgets a waiting removal without the second key, if there is one.
func (k Keeper) dropExit(ctx context.Context, owner sdk.AccAddress) error {
	c, err := k.Exits.Get(ctx, owner)
	if errors.Is(err, collections.ErrNotFound) {
		return nil
	} else if err != nil {
		return err
	}
	if err := k.Exits.Remove(ctx, owner); err != nil {
		return err
	}
	return k.ExitQueue.Remove(ctx, collections.Join(c.ApplyAt, owner))
}

// addTransfer stores a waiting transfer with its queue and indexes.
func (k Keeper) addTransfer(ctx context.Context, t types.PendingTransfer) error {
	if err := k.Transfers.Set(ctx, t.Id, t); err != nil {
		return err
	}
	if err := k.TransferQueue.Set(ctx, collections.Join(t.ReleaseAt, t.Id)); err != nil {
		return err
	}
	if err := k.ByOwner.Set(ctx, collections.Join(sdk.MustAccAddressFromBech32(t.Owner), t.Id)); err != nil {
		return err
	}
	return k.ByReceiver.Set(ctx, collections.Join(sdk.MustAccAddressFromBech32(t.To), t.Id))
}

// payOut sends a waiting transfer to its receiver (the caller removed it).
func (k Keeper) payOut(ctx context.Context, t types.PendingTransfer) error {
	return k.bank.SendCoinsFromModuleToAccount(ctx, types.ModuleName, sdk.MustAccAddressFromBech32(t.To), t.Amount)
}

// newChange numbers a change and makes it wait. It returns the id, by which
// the second key confirms it.
func (k Keeper) newChange(ctx context.Context, owner sdk.AccAddress, c types.PendingChange) (uint64, error) {
	id, err := k.NextID.Next(ctx)
	if err != nil {
		return 0, err
	}
	c.Id = id
	return id, k.addChange(ctx, owner, c)
}

func (k Keeper) addChange(ctx context.Context, owner sdk.AccAddress, c types.PendingChange) error {
	if ok, _ := k.Changes.Has(ctx, owner); ok {
		return types.ErrPendingChange.Wrap("cancel it first (kaptrad tx guard cancel <owner> 0) or wait until it applies")
	}
	if err := k.Changes.Set(ctx, owner, c); err != nil {
		return err
	}
	return k.ChangeQueue.Set(ctx, collections.Join(c.ApplyAt, owner))
}

func (k Keeper) dropChange(ctx context.Context, owner sdk.AccAddress) (types.PendingChange, error) {
	c, err := k.Changes.Get(ctx, owner)
	if err != nil {
		return c, types.ErrNotFound.Wrap("no waiting change")
	}
	if err := k.Changes.Remove(ctx, owner); err != nil {
		return c, err
	}
	return c, k.ChangeQueue.Remove(ctx, collections.Join(c.ApplyAt, owner))
}

// rotate gives the account a new key. The address stays; the ante handler
// accepts a signer key that differs from the address once it is the stored key.
func (k Keeper) rotate(ctx context.Context, owner sdk.AccAddress, pk cryptotypes.PubKey) error {
	acc := k.ak.GetAccount(ctx, owner)
	if acc == nil {
		return types.ErrNotFound.Wrapf("account %s", owner)
	}
	if err := acc.SetPubKey(pk); err != nil {
		return types.ErrBadKey.Wrap(err.Error())
	}
	k.ak.SetAccount(ctx, acc)
	return nil
}

func (k Keeper) applyChange(ctx context.Context, c types.PendingChange) error {
	owner := sdk.MustAccAddressFromBech32(c.Owner)
	switch c.Kind {
	case types.ChangeKind_CHANGE_KIND_SET_GUARD:
		if c.NewGuard == nil {
			return errors.New("set guard without settings")
		}
		return k.setGuard(ctx, owner, *c.NewGuard)
	case types.ChangeKind_CHANGE_KIND_REMOVE_GUARD:
		return k.removeGuard(ctx, owner)
	case types.ChangeKind_CHANGE_KIND_ROTATE_KEY, types.ChangeKind_CHANGE_KIND_RECOVER:
		pk, ok := c.NewPubKey.GetCachedValue().(cryptotypes.PubKey)
		if !ok {
			return errors.New("key change without a key")
		}
		// a removal asked with the old key does not outlive that key
		if err := k.dropExit(ctx, owner); err != nil {
			return err
		}
		return k.rotate(ctx, owner, pk)
	}
	return fmt.Errorf("unknown change kind %d", c.Kind)
}

func (k Keeper) refund(ctx context.Context, t types.PendingTransfer) error {
	owner := sdk.MustAccAddressFromBech32(t.Owner)
	if err := k.removeTransfer(ctx, t); err != nil {
		return err
	}
	return k.bank.SendCoinsFromModuleToAccount(ctx, types.ModuleName, owner, t.Amount)
}

func (k Keeper) removeTransfer(ctx context.Context, t types.PendingTransfer) error {
	if err := k.Transfers.Remove(ctx, t.Id); err != nil {
		return err
	}
	if err := k.TransferQueue.Remove(ctx, collections.Join(t.ReleaseAt, t.Id)); err != nil {
		return err
	}
	if err := k.ByOwner.Remove(ctx, collections.Join(sdk.MustAccAddressFromBech32(t.Owner), t.Id)); err != nil {
		return err
	}
	return k.ByReceiver.Remove(ctx, collections.Join(sdk.MustAccAddressFromBech32(t.To), t.Id))
}

// BackfillReceivers fills the receiver index for transfers stored before it
// existed (the v15-confirm upgrade of a running chain).
func (k Keeper) BackfillReceivers(ctx context.Context) error {
	return k.Transfers.Walk(ctx, nil, func(id uint64, t types.PendingTransfer) (bool, error) {
		return false, k.ByReceiver.Set(ctx, collections.Join(sdk.MustAccAddressFromBech32(t.To), id))
	})
}

// NumberChanges gives an id to changes stored before they had one (the
// v18-market-guard-fixes upgrade): the second key confirms a change by id.
func (k Keeper) NumberChanges(ctx context.Context) error {
	var old []types.PendingChange
	if err := k.Changes.Walk(ctx, nil, func(_ sdk.AccAddress, c types.PendingChange) (bool, error) {
		if c.Id == 0 {
			old = append(old, c)
		}
		return false, nil
	}); err != nil {
		return err
	}
	for _, c := range old {
		id, err := k.NextID.Next(ctx)
		if err != nil {
			return err
		}
		c.Id = id
		if err := k.Changes.Set(ctx, sdk.MustAccAddressFromBech32(c.Owner), c); err != nil {
			return err
		}
	}
	return nil
}

// due lists the accounts at the head of a change queue whose time has come.
func due(ctx context.Context, queue collections.KeySet[collections.Pair[int64, sdk.AccAddress]], t0 int64) ([]sdk.AccAddress, error) {
	rng := new(collections.Range[collections.Pair[int64, sdk.AccAddress]]).EndInclusive(collections.Join(t0, sdk.AccAddress(bytesMax)))
	var owners []sdk.AccAddress
	err := queue.Walk(ctx, rng, func(key collections.Pair[int64, sdk.AccAddress]) (bool, error) {
		owners = append(owners, key.K2())
		return len(owners) >= types.MaxChangesPerBlock, nil
	})
	return owners, err
}

// EndBlock pays out transfers whose time has come and applies due changes.
// A payout that fails (the receiver became a blocked address) goes back to
// the owner instead; nothing here can halt the chain.
func (k Keeper) EndBlock(ctx context.Context) error {
	t0 := now(ctx)
	sctx := sdk.UnwrapSDKContext(ctx)
	n := 0
	rng := new(collections.Range[collections.Pair[int64, uint64]]).EndInclusive(collections.Join(t0, ^uint64(0)))
	it, err := k.TransferQueue.Iterate(ctx, rng)
	if err != nil {
		return err
	}
	var ids []uint64
	for ; it.Valid() && n < types.MaxReleasesPerBlock; it.Next() {
		key, err := it.Key()
		if err != nil {
			it.Close()
			return err
		}
		ids = append(ids, key.K2())
		n++
	}
	it.Close()
	for _, id := range ids {
		t, err := k.Transfers.Get(ctx, id)
		if err != nil {
			return err
		}
		if err := k.removeTransfer(ctx, t); err != nil {
			return err
		}
		if t.NeedsConfirm {
			// a protected transfer nobody confirmed in time goes back
			if err := k.bank.SendCoinsFromModuleToAccount(ctx, types.ModuleName, sdk.MustAccAddressFromBech32(t.Owner), t.Amount); err != nil {
				return err
			}
			sctx.EventManager().EmitEvent(sdk.NewEvent("guard_transfer_expired",
				sdk.NewAttribute("id", fmt.Sprint(id)), sdk.NewAttribute("owner", t.Owner), sdk.NewAttribute("to", t.To), sdk.NewAttribute("amount", t.Amount.String())))
			continue
		}
		cctx, write := sctx.CacheContext()
		if err := k.payOut(cctx, t); err != nil {
			k.logger(ctx).Error("guarded transfer refunded", "id", id, "err", err)
			if err := k.bank.SendCoinsFromModuleToAccount(ctx, types.ModuleName, sdk.MustAccAddressFromBech32(t.Owner), t.Amount); err != nil {
				return err
			}
			continue
		}
		write()
		sctx.EventManager().EmitEvent(sdk.NewEvent("guard_transfer_released",
			sdk.NewAttribute("id", fmt.Sprint(id)), sdk.NewAttribute("owner", t.Owner), sdk.NewAttribute("to", t.To), sdk.NewAttribute("amount", t.Amount.String())))
	}

	owners, err := due(ctx, k.ChangeQueue, t0)
	if err != nil {
		return err
	}
	for _, owner := range owners {
		c, err := k.dropChange(ctx, owner)
		if err != nil {
			return err
		}
		cctx, write := sctx.CacheContext()
		if err := k.applyChange(cctx, c); err != nil {
			k.logger(ctx).Error("guard change not applied", "owner", c.Owner, "err", err)
			continue
		}
		write()
		sctx.EventManager().EmitEvent(sdk.NewEvent("guard_change_applied",
			sdk.NewAttribute("owner", c.Owner), sdk.NewAttribute("kind", c.Kind.String())))
	}

	exits, err := due(ctx, k.ExitQueue, t0)
	if err != nil {
		return err
	}
	for _, owner := range exits {
		if err := k.removeGuard(ctx, owner); err != nil { // drops the exit too
			return err
		}
		if err := k.dropExit(ctx, owner); err != nil { // no guard: nothing dropped it
			return err
		}
		sctx.EventManager().EmitEvent(sdk.NewEvent("guard_change_applied",
			sdk.NewAttribute("owner", owner.String()), sdk.NewAttribute("kind", types.ChangeKind_CHANGE_KIND_REMOVE_GUARD.String()),
			sdk.NewAttribute("without_second_key", "true")))
	}
	return nil
}

// longer than any address, so a range ending at (t, bytesMax) holds every
// address at time t
var bytesMax = []byte{0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
	0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff}

// InitGenesis and ExportGenesis

func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	for _, g := range gs.Guards {
		if err := k.setGuard(ctx, sdk.MustAccAddressFromBech32(g.Address), g); err != nil {
			return err
		}
	}
	for _, t := range gs.Transfers {
		if err := k.addTransfer(ctx, t); err != nil {
			return err
		}
	}
	for _, a := range gs.RefuseProtected {
		if err := k.RefuseProtected.Set(ctx, sdk.MustAccAddressFromBech32(a)); err != nil {
			return err
		}
	}
	for _, c := range gs.Changes {
		if err := k.addChange(ctx, sdk.MustAccAddressFromBech32(c.Owner), c); err != nil {
			return err
		}
	}
	for _, c := range gs.Exits {
		if err := k.addExit(ctx, sdk.MustAccAddressFromBech32(c.Owner), c); err != nil {
			return err
		}
	}
	next := gs.NextTransferId
	if next == 0 {
		next = 1
	}
	if err := k.NextID.Set(ctx, next); err != nil {
		return err
	}
	return k.NumberChanges(ctx)
}

func (k Keeper) ExportGenesis(ctx context.Context) (*types.GenesisState, error) {
	gs := &types.GenesisState{}
	if err := k.Guards.Walk(ctx, nil, func(_ sdk.AccAddress, g types.Guard) (bool, error) {
		gs.Guards = append(gs.Guards, g)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.Transfers.Walk(ctx, nil, func(_ uint64, t types.PendingTransfer) (bool, error) {
		gs.Transfers = append(gs.Transfers, t)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.Changes.Walk(ctx, nil, func(_ sdk.AccAddress, c types.PendingChange) (bool, error) {
		gs.Changes = append(gs.Changes, c)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.Exits.Walk(ctx, nil, func(_ sdk.AccAddress, c types.PendingChange) (bool, error) {
		gs.Exits = append(gs.Exits, c)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.RefuseProtected.Walk(ctx, nil, func(a sdk.AccAddress) (bool, error) {
		gs.RefuseProtected = append(gs.RefuseProtected, a.String())
		return false, nil
	}); err != nil {
		return nil, err
	}
	next, err := k.NextID.Peek(ctx)
	if err != nil {
		return nil, err
	}
	gs.NextTransferId = next
	return gs, nil
}
