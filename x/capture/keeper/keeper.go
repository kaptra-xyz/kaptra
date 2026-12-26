package keeper

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"

	"cosmossdk.io/collections"
	"cosmossdk.io/core/address"
	storetypes "cosmossdk.io/core/store"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"

	"github.com/kaptra-xyz/kaptra/x/capture/types"
)

// Keeper stores captured documents: a fingerprint, the parties who sign it
// and who holds its rights. No document, picture or personal data is stored.
type Keeper struct {
	cdc          codec.BinaryCodec
	addressCodec address.Codec
	authority    string

	Schema      collections.Schema
	Params      collections.Item[types.Params]
	NextID      collections.Sequence
	Records     collections.Map[uint64, types.Record]
	HashIndex   collections.KeySet[collections.Pair[[]byte, uint64]]
	SignerIndex collections.KeySet[collections.Pair[[]byte, uint64]]
	HolderIndex collections.KeySet[collections.Pair[[]byte, uint64]]
	Forwards    collections.Map[collections.Pair[uint64, uint64], types.Forward]
}

func NewKeeper(cdc codec.BinaryCodec, storeService storetypes.KVStoreService, addressCodec address.Codec, authority string) Keeper {
	sb := collections.NewSchemaBuilder(storeService)
	pairBU := collections.PairKeyCodec(collections.BytesKey, collections.Uint64Key)
	k := Keeper{
		cdc: cdc, addressCodec: addressCodec, authority: authority,
		Params:      collections.NewItem(sb, types.ParamsKey, "params", codec.CollValue[types.Params](cdc)),
		NextID:      collections.NewSequence(sb, types.NextIDKey, "next_id"),
		Records:     collections.NewMap(sb, types.RecordsKey, "records", collections.Uint64Key, codec.CollValue[types.Record](cdc)),
		HashIndex:   collections.NewKeySet(sb, types.HashIndexKey, "hash_index", pairBU),
		SignerIndex: collections.NewKeySet(sb, types.SignerIndexKey, "signer_index", pairBU),
		HolderIndex: collections.NewKeySet(sb, types.HolderIndexKey, "holder_index", pairBU),
		Forwards: collections.NewMap(sb, types.ForwardsKey, "forwards",
			collections.PairKeyCodec(collections.Uint64Key, collections.Uint64Key), codec.CollValue[types.Forward](cdc)),
	}
	schema, err := sb.Build()
	if err != nil {
		panic(err)
	}
	k.Schema = schema
	return k
}

func (k Keeper) GetAuthority() string { return k.authority }

func (k Keeper) addr(s, field string) (sdk.AccAddress, error) {
	b, err := k.addressCodec.StringToBytes(s)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid %s: %v", types.ErrInvalidRecord, field, err)
	}
	return b, nil
}

func (k Keeper) get(ctx context.Context, id uint64) (types.Record, error) {
	r, err := k.Records.Get(ctx, id)
	if errors.Is(err, collections.ErrNotFound) {
		return r, fmt.Errorf("%w: %d", types.ErrNotFound, id)
	}
	return r, err
}

func emit(ctx context.Context, typ string, r types.Record, attrs ...sdk.Attribute) {
	all := append([]sdk.Attribute{
		sdk.NewAttribute("id", strconv.FormatUint(r.Id, 10)),
		sdk.NewAttribute("hash", hex.EncodeToString(r.Hash)),
		sdk.NewAttribute("kind", r.Kind),
	}, attrs...)
	sdk.UnwrapSDKContext(ctx).EventManager().EmitEvent(sdk.NewEvent(typ, all...))
}

// Capture stores a new record. With no slots it is complete at once: a
// timestamped proof that the creator had this document (a receipt, a photo,
// a certificate the creator issues alone).
func (k Keeper) Capture(ctx context.Context, msg *types.MsgCapture) (uint64, error) {
	creator, err := k.addr(msg.Creator, "creator")
	if err != nil {
		return 0, err
	}
	if err := types.ValidateHash("hash", msg.Hash, false); err != nil {
		return 0, err
	}
	if err := types.ValidateHash("meta_hash", msg.MetaHash, true); err != nil {
		return 0, err
	}
	if err := types.ValidateKind(msg.Kind); err != nil {
		return 0, err
	}
	params, err := k.Params.Get(ctx)
	if err != nil {
		return 0, err
	}
	if uint32(len(msg.Slots)) > params.MaxSlots {
		return 0, fmt.Errorf("%w: at most %d signers", types.ErrInvalidRecord, params.MaxSlots)
	}
	now := sdk.UnwrapSDKContext(ctx).BlockTime().Unix()
	deadline := msg.Deadline
	if deadline == 0 {
		deadline = now + params.MaxOpenSeconds
	}
	if deadline <= now || deadline > now+params.MaxOpenSeconds {
		return 0, fmt.Errorf("%w: deadline must be within %d seconds from now", types.ErrInvalidRecord, params.MaxOpenSeconds)
	}

	slots := make([]types.Slot, len(msg.Slots))
	signers := make([][]byte, 0, len(msg.Slots))
	for i, s := range msg.Slots {
		if err := types.ValidateRole(s.Role); err != nil {
			return 0, err
		}
		switch {
		case s.Signer != "" && len(s.InviteKey) > 0:
			return 0, fmt.Errorf("%w: slot %d has both a signer and an invitation", types.ErrInvalidRecord, i)
		case s.Signer != "":
			a, err := k.addr(s.Signer, "signer")
			if err != nil {
				return 0, err
			}
			for _, o := range signers {
				if bytes.Equal(o, a) {
					return 0, fmt.Errorf("%w: %s is in two slots", types.ErrInvalidRecord, s.Signer)
				}
			}
			signers = append(signers, a)
		case len(s.InviteKey) == types.InviteKeyLen:
			for j := 0; j < i; j++ {
				if bytes.Equal(slots[j].InviteKey, s.InviteKey) {
					return 0, fmt.Errorf("%w: two slots share an invitation key", types.ErrInvalidRecord)
				}
			}
		default:
			return 0, fmt.Errorf("%w: slot %d needs a signer or a %d-byte invitation key", types.ErrInvalidRecord, i, types.InviteKeyLen)
		}
		slots[i] = types.Slot{Role: s.Role, Signer: s.Signer, InviteKey: s.InviteKey}
	}

	id, err := k.NextID.Next(ctx)
	if err != nil {
		return 0, err
	}
	r := types.Record{
		Id: id, Creator: msg.Creator, Hash: msg.Hash, Kind: msg.Kind, MetaHash: msg.MetaHash,
		Slots: slots, Status: types.STATUS_OPEN, CreatedAt: now, Deadline: deadline,
		Holder: msg.Creator, Transferable: msg.Transferable, Revocable: msg.Revocable,
	}
	if len(slots) == 0 {
		r.Status = types.STATUS_COMPLETE
		r.CompletedAt = now
	}
	if err := k.Records.Set(ctx, id, r); err != nil {
		return 0, err
	}
	if err := k.HashIndex.Set(ctx, collections.Join(msg.Hash, id)); err != nil {
		return 0, err
	}
	if err := k.HolderIndex.Set(ctx, collections.Join([]byte(creator), id)); err != nil {
		return 0, err
	}
	for _, a := range signers {
		if err := k.SignerIndex.Set(ctx, collections.Join(a, id)); err != nil {
			return 0, err
		}
	}
	emit(ctx, "capture_created", r,
		sdk.NewAttribute("creator", msg.Creator),
		sdk.NewAttribute("slots", strconv.Itoa(len(slots))),
		sdk.NewAttribute("status", r.Status.String()))
	return id, nil
}

// claim checks that signer may act on slot i, claiming an invitation slot
// on the way. It returns the record with the slot filled in.
func (k Keeper) claim(ctx context.Context, r *types.Record, slot uint32, signer string, inviteSig []byte) (sdk.AccAddress, error) {
	if r.Status != types.STATUS_OPEN {
		return nil, fmt.Errorf("%w: %s", types.ErrNotOpen, r.Status)
	}
	sdkCtx := sdk.UnwrapSDKContext(ctx)
	if sdkCtx.BlockTime().Unix() > r.Deadline {
		return nil, types.ErrExpired
	}
	if int(slot) >= len(r.Slots) {
		return nil, fmt.Errorf("%w: no slot %d", types.ErrWrongSigner, slot)
	}
	a, err := k.addr(signer, "signer")
	if err != nil {
		return nil, err
	}
	s := &r.Slots[slot]
	if s.SignedAt != 0 || s.Declined {
		return nil, types.ErrAlreadySigned
	}
	if s.Signer != "" {
		if s.Signer != signer {
			return nil, types.ErrWrongSigner
		}
		return a, nil
	}
	// An invitation slot: the signer proves the invitation key and must not
	// already be a party of this record.
	for i, o := range r.Slots {
		if uint32(i) != slot && o.Signer == signer {
			return nil, fmt.Errorf("%w: already a party of this record", types.ErrWrongSigner)
		}
	}
	if len(inviteSig) != types.InviteSigLen ||
		!ed25519.Verify(ed25519.PublicKey(s.InviteKey), types.InviteSignBytes(sdkCtx.ChainID(), r.Id, slot, signer), inviteSig) {
		return nil, types.ErrBadInvite
	}
	s.Signer = signer
	if err := k.SignerIndex.Set(ctx, collections.Join([]byte(a), r.Id)); err != nil {
		return nil, err
	}
	return a, nil
}

// Sign signs one slot. The last signature completes the record.
func (k Keeper) Sign(ctx context.Context, msg *types.MsgSign) (bool, error) {
	if err := types.ValidateHash("mark_hash", msg.MarkHash, true); err != nil {
		return false, err
	}
	if err := types.ValidateEvidence(msg.EvidenceType, msg.EvidenceHash); err != nil {
		return false, err
	}
	r, err := k.get(ctx, msg.Id)
	if err != nil {
		return false, err
	}
	if !bytes.Equal(msg.Hash, r.Hash) {
		return false, types.ErrHashMismatch
	}
	if _, err := k.claim(ctx, &r, msg.Slot, msg.Signer, msg.InviteSig); err != nil {
		return false, err
	}
	now := sdk.UnwrapSDKContext(ctx).BlockTime().Unix()
	s := &r.Slots[msg.Slot]
	s.SignedAt = now
	s.MarkHash = msg.MarkHash
	s.EvidenceType = msg.EvidenceType
	s.EvidenceHash = msg.EvidenceHash
	complete := true
	for _, o := range r.Slots {
		if o.SignedAt == 0 {
			complete = false
			break
		}
	}
	if complete {
		r.Status = types.STATUS_COMPLETE
		r.CompletedAt = now
	}
	if err := k.Records.Set(ctx, r.Id, r); err != nil {
		return false, err
	}
	emit(ctx, "capture_signed", r,
		sdk.NewAttribute("signer", msg.Signer),
		sdk.NewAttribute("slot", strconv.FormatUint(uint64(msg.Slot), 10)),
		sdk.NewAttribute("role", s.Role),
		sdk.NewAttribute("evidence_type", msg.EvidenceType),
		sdk.NewAttribute("status", r.Status.String()))
	return complete, nil
}

// Decline closes the record: a contract one party refused is void.
func (k Keeper) Decline(ctx context.Context, msg *types.MsgDecline) error {
	r, err := k.get(ctx, msg.Id)
	if err != nil {
		return err
	}
	if _, err := k.claim(ctx, &r, msg.Slot, msg.Signer, msg.InviteSig); err != nil {
		return err
	}
	r.Slots[msg.Slot].Declined = true
	r.Status = types.STATUS_DECLINED
	if err := k.Records.Set(ctx, r.Id, r); err != nil {
		return err
	}
	emit(ctx, "capture_declined", r, sdk.NewAttribute("signer", msg.Signer))
	return nil
}

// Cancel withdraws an open record (creator only).
func (k Keeper) Cancel(ctx context.Context, msg *types.MsgCancel) error {
	r, err := k.get(ctx, msg.Id)
	if err != nil {
		return err
	}
	if r.Creator != msg.Creator {
		return types.ErrUnauthorized
	}
	if r.Status != types.STATUS_OPEN {
		return fmt.Errorf("%w: %s", types.ErrNotOpen, r.Status)
	}
	r.Status = types.STATUS_CANCELLED
	if err := k.Records.Set(ctx, r.Id, r); err != nil {
		return err
	}
	emit(ctx, "capture_cancelled", r)
	return nil
}

// Revoke withdraws a complete record the creator marked revocable.
func (k Keeper) Revoke(ctx context.Context, msg *types.MsgRevoke) error {
	r, err := k.get(ctx, msg.Id)
	if err != nil {
		return err
	}
	if r.Creator != msg.Creator || !r.Revocable {
		return types.ErrUnauthorized
	}
	if r.Status != types.STATUS_COMPLETE {
		return fmt.Errorf("%w: only a complete record can be revoked", types.ErrUnauthorized)
	}
	r.Status = types.STATUS_REVOKED
	if err := k.Records.Set(ctx, r.Id, r); err != nil {
		return err
	}
	emit(ctx, "capture_revoked", r)
	return nil
}

// Forward hands the rights of a complete, transferable record to another
// account and keeps the history.
func (k Keeper) Forward(ctx context.Context, msg *types.MsgForward) error {
	if err := types.ValidateHash("note_hash", msg.NoteHash, true); err != nil {
		return err
	}
	r, err := k.get(ctx, msg.Id)
	if err != nil {
		return err
	}
	if r.Holder != msg.Holder {
		return types.ErrUnauthorized
	}
	if !r.Transferable || r.Status != types.STATUS_COMPLETE {
		return types.ErrNotTransferable
	}
	from, err := k.addr(msg.Holder, "holder")
	if err != nil {
		return err
	}
	to, err := k.addr(msg.To, "to")
	if err != nil {
		return err
	}
	if from.Equals(to) {
		return fmt.Errorf("%w: already the holder", types.ErrInvalidRecord)
	}
	r.Forwards++
	r.Holder = msg.To
	f := types.Forward{
		RecordId: r.Id, Seq: r.Forwards, From: msg.Holder, To: msg.To,
		Time: sdk.UnwrapSDKContext(ctx).BlockTime().Unix(), NoteHash: msg.NoteHash,
	}
	if err := k.Forwards.Set(ctx, collections.Join(r.Id, f.Seq), f); err != nil {
		return err
	}
	if err := k.HolderIndex.Remove(ctx, collections.Join([]byte(from), r.Id)); err != nil {
		return err
	}
	if err := k.HolderIndex.Set(ctx, collections.Join([]byte(to), r.Id)); err != nil {
		return err
	}
	if err := k.Records.Set(ctx, r.Id, r); err != nil {
		return err
	}
	emit(ctx, "capture_forwarded", r, sdk.NewAttribute("from", msg.Holder), sdk.NewAttribute("to", msg.To))
	return nil
}

// View fills in EXPIRED for an open record past its deadline.
func View(ctx context.Context, r types.Record) types.Record {
	if r.Status == types.STATUS_OPEN && sdk.UnwrapSDKContext(ctx).BlockTime().Unix() > r.Deadline {
		r.Status = types.STATUS_EXPIRED
	}
	return r
}

func (k Keeper) InitGenesis(ctx context.Context, gs types.GenesisState) error {
	if err := k.Params.Set(ctx, gs.Params); err != nil {
		return err
	}
	next := gs.NextId
	if next == 0 {
		next = 1
	}
	if err := k.NextID.Set(ctx, next); err != nil {
		return err
	}
	for _, r := range gs.Records {
		if err := k.Records.Set(ctx, r.Id, r); err != nil {
			return err
		}
		if err := k.HashIndex.Set(ctx, collections.Join(r.Hash, r.Id)); err != nil {
			return err
		}
		h, err := k.addr(r.Holder, "holder")
		if err != nil {
			return err
		}
		if err := k.HolderIndex.Set(ctx, collections.Join([]byte(h), r.Id)); err != nil {
			return err
		}
		for _, s := range r.Slots {
			if s.Signer == "" {
				continue
			}
			a, err := k.addr(s.Signer, "signer")
			if err != nil {
				return err
			}
			if err := k.SignerIndex.Set(ctx, collections.Join([]byte(a), r.Id)); err != nil {
				return err
			}
		}
	}
	for _, f := range gs.Forwards {
		if err := k.Forwards.Set(ctx, collections.Join(f.RecordId, f.Seq), f); err != nil {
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
	next, err := k.NextID.Peek(ctx)
	if err != nil {
		return nil, err
	}
	gs := &types.GenesisState{Params: params, NextId: next}
	if err := k.Records.Walk(ctx, nil, func(_ uint64, r types.Record) (bool, error) {
		gs.Records = append(gs.Records, r)
		return false, nil
	}); err != nil {
		return nil, err
	}
	if err := k.Forwards.Walk(ctx, nil, func(_ collections.Pair[uint64, uint64], f types.Forward) (bool, error) {
		gs.Forwards = append(gs.Forwards, f)
		return false, nil
	}); err != nil {
		return nil, err
	}
	return gs, nil
}
