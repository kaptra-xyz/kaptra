package keeper

import (
	"context"
	"strconv"

	"cosmossdk.io/collections"

	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	sdkerrors "github.com/cosmos/cosmos-sdk/types/errors"

	"github.com/kaptra-xyz/kaptra/x/guard/types"
)

type msgServer struct{ Keeper }

func NewMsgServerImpl(k Keeper) types.MsgServer { return msgServer{k} }

var _ types.MsgServer = msgServer{}

func addr(s string) (sdk.AccAddress, error) {
	a, err := sdk.AccAddressFromBech32(s)
	if err != nil {
		return nil, sdkerrors.ErrInvalidAddress.Wrap(err.Error())
	}
	return a, nil
}

func event(ctx context.Context, name string, attrs ...string) {
	ev := sdk.NewEvent(name)
	for i := 0; i+1 < len(attrs); i += 2 {
		ev = ev.AppendAttributes(sdk.NewAttribute(attrs[i], attrs[i+1]))
	}
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(ev)
}

func (m msgServer) SetGuard(ctx context.Context, msg *types.MsgSetGuard) (*types.MsgSetGuardResponse, error) {
	owner, err := addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	g := types.Guard{Address: msg.Owner, TransferDelay: msg.TransferDelay, Guardian: msg.Guardian, RecoveryDelay: msg.RecoveryDelay, Confirmer: msg.Confirmer}
	if err := g.Validate(); err != nil {
		return nil, err
	}
	cur, err := m.Guards.Get(ctx, owner)
	if err != nil {
		// a new guard only makes the account safer: it applies at once
		if err := m.setGuard(ctx, owner, g); err != nil {
			return nil, err
		}
		event(ctx, "guard_set", "owner", msg.Owner, "transfer_delay", strconv.FormatUint(g.TransferDelay, 10), "guardian", g.Guardian, "confirmer", g.Confirmer)
		return &types.MsgSetGuardResponse{}, nil
	}
	at := now(ctx) + cur.ChangeDelay()
	id, err := m.newChange(ctx, owner, types.PendingChange{Owner: msg.Owner, Kind: types.ChangeKind_CHANGE_KIND_SET_GUARD,
		NewGuard: &g, RequestedBy: msg.Owner, RequestedAt: now(ctx), ApplyAt: at})
	if err != nil {
		return nil, err
	}
	event(ctx, "guard_change_requested", "id", strconv.FormatUint(id, 10), "owner", msg.Owner, "kind", "set_guard")
	return &types.MsgSetGuardResponse{Pending: true, ApplyAt: at}, nil
}

func (m msgServer) RemoveGuard(ctx context.Context, msg *types.MsgRemoveGuard) (*types.MsgRemoveGuardResponse, error) {
	owner, err := addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	cur, err := m.Guards.Get(ctx, owner)
	if err != nil {
		return nil, types.ErrNoGuard
	}
	if msg.WithoutSecondKey {
		return m.requestExit(ctx, owner, cur)
	}
	at := now(ctx) + cur.ChangeDelay()
	id, err := m.newChange(ctx, owner, types.PendingChange{Owner: msg.Owner, Kind: types.ChangeKind_CHANGE_KIND_REMOVE_GUARD,
		RequestedBy: msg.Owner, RequestedAt: now(ctx), ApplyAt: at})
	if err != nil {
		return nil, err
	}
	event(ctx, "guard_change_requested", "id", strconv.FormatUint(id, 10), "owner", msg.Owner, "kind", "remove_guard")
	return &types.MsgRemoveGuardResponse{ApplyAt: at}, nil
}

// requestExit starts the removal of a guard that only the owner can cancel.
func (m msgServer) requestExit(ctx context.Context, owner sdk.AccAddress, g types.Guard) (*types.MsgRemoveGuardResponse, error) {
	if g.Confirmer == "" && g.Guardian == "" {
		return nil, sdkerrors.ErrInvalidRequest.Wrap("the guard has no second key and no guardian: remove it the ordinary way")
	}
	id, err := m.NextID.Next(ctx)
	if err != nil {
		return nil, err
	}
	at := now(ctx) + types.ExitDelay
	if err := m.addExit(ctx, owner, types.PendingChange{Id: id, Owner: g.Address, Kind: types.ChangeKind_CHANGE_KIND_REMOVE_GUARD,
		RequestedBy: g.Address, RequestedAt: now(ctx), ApplyAt: at}); err != nil {
		return nil, err
	}
	event(ctx, "guard_change_requested", "id", strconv.FormatUint(id, 10), "owner", g.Address, "kind", "remove_guard", "without_second_key", "true",
		"apply_at", strconv.FormatInt(at, 10))
	return &types.MsgRemoveGuardResponse{ApplyAt: at}, nil
}

func (m msgServer) ScheduleSend(ctx context.Context, msg *types.MsgScheduleSend) (*types.MsgScheduleSendResponse, error) {
	owner, err := addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	to, err := addr(msg.To)
	if err != nil {
		return nil, err
	}
	if !msg.Amount.IsValid() || msg.Amount.IsZero() {
		return nil, sdkerrors.ErrInvalidCoins.Wrap(msg.Amount.String())
	}
	if m.bank.BlockedAddr(to) {
		return nil, sdkerrors.ErrUnauthorized.Wrapf("%s cannot receive coins", msg.To)
	}
	g, err := m.Guards.Get(ctx, owner)
	if err != nil {
		return nil, types.ErrNoGuard.Wrap("use a normal send")
	}
	count := 0
	rng := collections.NewPrefixedPairRange[sdk.AccAddress, uint64](owner)
	if err := m.ByOwner.Walk(ctx, rng, func(collections.Pair[sdk.AccAddress, uint64]) (bool, error) {
		count++
		return count >= types.MaxPendingTransfers, nil
	}); err != nil {
		return nil, err
	}
	if count >= types.MaxPendingTransfers {
		return nil, types.ErrTooManyPending
	}
	protected := g.Confirmer != ""
	if protected {
		if to.Equals(owner) {
			return nil, sdkerrors.ErrInvalidRequest.Wrap("a protected transfer to yourself")
		}
		if refuses, err := m.RefuseProtected.Has(ctx, to); err != nil {
			return nil, err
		} else if refuses {
			return nil, types.ErrRefused.Wrapf("%s refuses protected transfers", msg.To)
		}
	}
	sdk.UnwrapSDKContext(ctx).GasMeter().ConsumeGas(types.ReleaseGas, "guard: release of the transfer")
	if err := m.bank.SendCoinsFromAccountToModule(ctx, owner, types.ModuleName, msg.Amount); err != nil {
		return nil, err
	}
	id, err := m.NextID.Next(ctx)
	if err != nil {
		return nil, err
	}
	t := types.PendingTransfer{Id: id, Owner: msg.Owner, To: msg.To, Amount: msg.Amount, RequestedAt: now(ctx),
		ReleaseAt: now(ctx) + int64(g.TransferDelay), NeedsConfirm: protected}
	if err := m.addTransfer(ctx, t); err != nil {
		return nil, err
	}
	event(ctx, "guard_transfer_scheduled", "id", strconv.FormatUint(id, 10), "owner", msg.Owner, "to", msg.To, "amount", msg.Amount.String(),
		"release_at", strconv.FormatInt(t.ReleaseAt, 10), "needs_confirm", strconv.FormatBool(protected))
	return &types.MsgScheduleSendResponse{Id: id, ReleaseAt: t.ReleaseAt}, nil
}

func (m msgServer) Cancel(ctx context.Context, msg *types.MsgCancel) (*types.MsgCancelResponse, error) {
	owner, err := addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	if _, err := addr(msg.Signer); err != nil {
		return nil, err
	}
	if msg.Exit {
		if msg.TransferId != 0 {
			return nil, sdkerrors.ErrInvalidRequest.Wrap("give a transfer id or exit, not both")
		}
		if msg.Signer != msg.Owner {
			return nil, types.ErrUnauthorized.Wrap("only the owner can stop a removal without the second key")
		}
		if ok, err := m.Exits.Has(ctx, owner); err != nil {
			return nil, err
		} else if !ok {
			return nil, types.ErrNotFound.Wrap("no removal without the second key is waiting")
		}
		if err := m.dropExit(ctx, owner); err != nil {
			return nil, err
		}
		event(ctx, "guard_change_cancelled", "owner", msg.Owner, "kind", types.ChangeKind_CHANGE_KIND_REMOVE_GUARD.String(), "by", msg.Signer, "without_second_key", "true")
		return &types.MsgCancelResponse{}, nil
	}
	allowed := msg.Signer == msg.Owner
	if g, err := m.Guards.Get(ctx, owner); err == nil &&
		((g.Guardian != "" && g.Guardian == msg.Signer) || (g.Confirmer != "" && g.Confirmer == msg.Signer)) {
		allowed = true
	}
	if msg.TransferId == 0 {
		c, err := m.Changes.Get(ctx, owner)
		if err != nil {
			return nil, types.ErrNotFound.Wrap("no waiting change")
		}
		// the owner, the guardian and the second key can each stop any waiting change: a thief
		// with the owner's key cannot remove the guard or swap the key, and a
		// recovery started by the guardian can be stopped by the owner
		if !allowed {
			return nil, types.ErrUnauthorized
		}
		if _, err := m.dropChange(ctx, owner); err != nil {
			return nil, err
		}
		event(ctx, "guard_change_cancelled", "owner", msg.Owner, "kind", c.Kind.String(), "by", msg.Signer)
		return &types.MsgCancelResponse{}, nil
	}
	if !allowed {
		return nil, types.ErrUnauthorized
	}
	t, err := m.Transfers.Get(ctx, msg.TransferId)
	if err != nil || t.Owner != msg.Owner {
		return nil, types.ErrNotFound.Wrapf("transfer %d of %s", msg.TransferId, msg.Owner)
	}
	if err := m.refund(ctx, t); err != nil {
		return nil, err
	}
	event(ctx, "guard_transfer_cancelled", "id", strconv.FormatUint(t.Id, 10), "owner", msg.Owner, "by", msg.Signer)
	return &types.MsgCancelResponse{}, nil
}

func newKey(a *codectypes.Any) (cryptotypes.PubKey, error) {
	if a == nil {
		return nil, types.ErrBadKey.Wrap("missing key")
	}
	pk, ok := a.GetCachedValue().(cryptotypes.PubKey)
	if !ok {
		return nil, types.ErrBadKey.Wrapf("not a public key: %s", a.TypeUrl)
	}
	if err := types.CheckKey(pk); err != nil {
		return nil, types.ErrBadKey.Wrap(err.Error())
	}
	return pk, nil
}

func (m msgServer) RotateKey(ctx context.Context, msg *types.MsgRotateKey) (*types.MsgRotateKeyResponse, error) {
	owner, err := addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	pk, err := newKey(msg.NewPubKey)
	if err != nil {
		return nil, err
	}
	if acc := m.ak.GetAccount(ctx, owner); acc != nil && acc.GetPubKey() != nil && acc.GetPubKey().Equals(pk) {
		return nil, types.ErrBadKey.Wrap("the account already has this key")
	}
	g, err := m.Guards.Get(ctx, owner)
	if err != nil {
		if err := m.rotate(ctx, owner, pk); err != nil {
			return nil, err
		}
		event(ctx, "guard_key_rotated", "owner", msg.Owner, "key_type", pk.Type())
		return &types.MsgRotateKeyResponse{}, nil
	}
	at := now(ctx) + g.ChangeDelay()
	id, err := m.newChange(ctx, owner, types.PendingChange{Owner: msg.Owner, Kind: types.ChangeKind_CHANGE_KIND_ROTATE_KEY,
		NewPubKey: msg.NewPubKey, RequestedBy: msg.Owner, RequestedAt: now(ctx), ApplyAt: at})
	if err != nil {
		return nil, err
	}
	event(ctx, "guard_change_requested", "id", strconv.FormatUint(id, 10), "owner", msg.Owner, "kind", "rotate_key", "key_type", pk.Type())
	return &types.MsgRotateKeyResponse{Pending: true, ApplyAt: at}, nil
}

func (m msgServer) Recover(ctx context.Context, msg *types.MsgRecover) (*types.MsgRecoverResponse, error) {
	owner, err := addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	pk, err := newKey(msg.NewPubKey)
	if err != nil {
		return nil, err
	}
	g, err := m.Guards.Get(ctx, owner)
	if err != nil {
		return nil, types.ErrNoGuard
	}
	if g.Guardian == "" || g.Guardian != msg.Guardian {
		return nil, types.ErrUnauthorized.Wrap("only the guardian can recover the account")
	}
	if g.RecoveryDelay == 0 {
		return nil, types.ErrUnauthorized.Wrap("the owner did not allow recovery by the guardian")
	}
	at := now(ctx) + int64(g.RecoveryDelay)
	id, err := m.newChange(ctx, owner, types.PendingChange{Owner: msg.Owner, Kind: types.ChangeKind_CHANGE_KIND_RECOVER,
		NewPubKey: msg.NewPubKey, RequestedBy: msg.Guardian, RequestedAt: now(ctx), ApplyAt: at})
	if err != nil {
		return nil, err
	}
	event(ctx, "guard_change_requested", "id", strconv.FormatUint(id, 10), "owner", msg.Owner, "kind", "recover", "key_type", pk.Type(), "by", msg.Guardian)
	return &types.MsgRecoverResponse{ApplyAt: at}, nil
}

// Confirm pays a protected transfer out at once, for good: once it is
// confirmed the coins are the receiver's and nobody can take them back. With
// transfer_id 0 it applies the change the owner asked for, named by change_id:
// a confirmation of one change never applies another that took its place.
func (m msgServer) Confirm(ctx context.Context, msg *types.MsgConfirm) (*types.MsgConfirmResponse, error) {
	owner, err := addr(msg.Owner)
	if err != nil {
		return nil, err
	}
	if _, err := addr(msg.Confirmer); err != nil {
		return nil, err
	}
	g, err := m.Guards.Get(ctx, owner)
	if err != nil {
		return nil, types.ErrNoGuard
	}
	if g.Confirmer == "" || g.Confirmer != msg.Confirmer {
		return nil, types.ErrUnauthorized.Wrap("only the account's second key can confirm")
	}
	if msg.TransferId == 0 {
		c, err := m.Changes.Get(ctx, owner)
		if err != nil {
			return nil, types.ErrNotFound.Wrap("no waiting change")
		}
		if msg.ChangeId == 0 || msg.ChangeId != c.Id {
			return nil, types.ErrNotFound.Wrapf("the waiting change is %d (%s), not %d: look at it and confirm it by its id", c.Id, c.Kind, msg.ChangeId)
		}
		if c.RequestedBy != c.Owner {
			// a recovery by the guardian keeps its full delay
			return nil, types.ErrUnauthorized.Wrap("only changes asked by the owner can be confirmed")
		}
		if _, err := m.dropChange(ctx, owner); err != nil {
			return nil, err
		}
		if err := m.applyChange(ctx, c); err != nil {
			return nil, err
		}
		event(ctx, "guard_change_confirmed", "owner", msg.Owner, "kind", c.Kind.String(), "by", msg.Confirmer)
		return &types.MsgConfirmResponse{}, nil
	}
	t, err := m.Transfers.Get(ctx, msg.TransferId)
	if err != nil || t.Owner != msg.Owner {
		return nil, types.ErrNotFound.Wrapf("transfer %d of %s", msg.TransferId, msg.Owner)
	}
	if !t.NeedsConfirm {
		return nil, types.ErrNotFound.Wrapf("transfer %d is not a protected transfer", msg.TransferId)
	}
	if err := m.removeTransfer(ctx, t); err != nil {
		return nil, err
	}
	if err := m.payOut(ctx, t); err != nil {
		return nil, err
	}
	event(ctx, "guard_transfer_confirmed", "id", strconv.FormatUint(t.Id, 10), "owner", t.Owner, "to", t.To, "amount", t.Amount.String(), "by", msg.Confirmer)
	return &types.MsgConfirmResponse{}, nil
}

// Reject lets the receiver send a waiting transfer back at once.
func (m msgServer) Reject(ctx context.Context, msg *types.MsgReject) (*types.MsgRejectResponse, error) {
	if _, err := addr(msg.Receiver); err != nil {
		return nil, err
	}
	t, err := m.Transfers.Get(ctx, msg.TransferId)
	if err != nil || t.To != msg.Receiver {
		return nil, types.ErrNotFound.Wrapf("transfer %d to %s", msg.TransferId, msg.Receiver)
	}
	if err := m.refund(ctx, t); err != nil {
		return nil, err
	}
	event(ctx, "guard_transfer_rejected", "id", strconv.FormatUint(t.Id, 10), "owner", t.Owner, "to", t.To, "amount", t.Amount.String())
	return &types.MsgRejectResponse{}, nil
}

func (m msgServer) SetReceivePolicy(ctx context.Context, msg *types.MsgSetReceivePolicy) (*types.MsgSetReceivePolicyResponse, error) {
	a, err := addr(msg.Address)
	if err != nil {
		return nil, err
	}
	if msg.RefuseProtected {
		err = m.RefuseProtected.Set(ctx, a)
	} else {
		err = m.RefuseProtected.Remove(ctx, a)
	}
	if err != nil {
		return nil, err
	}
	event(ctx, "guard_receive_policy", "address", msg.Address, "refuse_protected", strconv.FormatBool(msg.RefuseProtected))
	return &types.MsgSetReceivePolicyResponse{}, nil
}
