package keeper_test

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"testing"
	"time"

	storetypes "cosmossdk.io/store/types"

	addresscodec "github.com/cosmos/cosmos-sdk/codec/address"
	"github.com/cosmos/cosmos-sdk/runtime"
	"github.com/cosmos/cosmos-sdk/testutil"
	sdk "github.com/cosmos/cosmos-sdk/types"
	moduletestutil "github.com/cosmos/cosmos-sdk/types/module/testutil"

	"github.com/kaptra-xyz/kaptra/x/capture/keeper"
	"github.com/kaptra-xyz/kaptra/x/capture/types"
)

const chainID = "kaptra-testnet-1"

var (
	realtor = sdk.AccAddress("realtor_____________").String()
	buyer   = sdk.AccAddress("buyer_______________").String()
	seller  = sdk.AccAddress("seller______________").String()
	witness = sdk.AccAddress("witness_____________").String()
	thief   = sdk.AccAddress("thief_______________").String()
	doc     = sum("purchase agreement, flat 12")
)

func sum(s string) []byte { h := sha256.Sum256([]byte(s)); return h[:] }

func setup(t *testing.T) (sdk.Context, keeper.Keeper, types.MsgServer, types.QueryServer) {
	t.Helper()
	sdk.GetConfig().SetBech32PrefixForAccount("cosmos", "cosmospub")
	key := storetypes.NewKVStoreKey(types.StoreKey)
	ctx := testutil.DefaultContextWithDB(t, key, storetypes.NewTransientStoreKey("t")).Ctx.
		WithChainID(chainID).WithBlockTime(time.Unix(1_800_000_000, 0))
	cdc := moduletestutil.MakeTestEncodingConfig().Codec
	k := keeper.NewKeeper(cdc, runtime.NewKVStoreService(key), addresscodec.NewBech32Codec("cosmos"), "gov")
	if err := k.InitGenesis(ctx, *types.DefaultGenesis()); err != nil {
		t.Fatal(err)
	}
	return ctx, k, keeper.NewMsgServerImpl(k), keeper.NewQueryServerImpl(k)
}

func record(t *testing.T, ctx sdk.Context, q types.QueryServer, id uint64) types.Record {
	t.Helper()
	r, err := q.Record(ctx, &types.QueryRecordRequest{Id: id})
	if err != nil {
		t.Fatal(err)
	}
	return r.Record
}

// The realtor's case: buyer and seller are known, the witness gets a QR code.
func TestContractWithInvitation(t *testing.T) {
	ctx, _, srv, q := setup(t)
	pub, priv, _ := ed25519.GenerateKey(nil)
	res, err := srv.Capture(ctx, &types.MsgCapture{
		Creator: realtor, Hash: doc, Kind: "contract",
		Slots: []types.SlotSpec{{Role: "покупатель", Signer: buyer}, {Role: "vendedor", Signer: seller}, {Role: "witness", InviteKey: pub}},
	})
	if err != nil {
		t.Fatal(err)
	}
	id := res.Id

	// a stranger can not sign the buyer's slot, nor a different document
	if _, err := srv.Sign(ctx, &types.MsgSign{Signer: thief, Id: id, Slot: 0, Hash: doc}); !errors.Is(err, types.ErrWrongSigner) {
		t.Fatalf("thief signed: %v", err)
	}
	if _, err := srv.Sign(ctx, &types.MsgSign{Signer: buyer, Id: id, Slot: 0, Hash: sum("other")}); !errors.Is(err, types.ErrHashMismatch) {
		t.Fatalf("wrong doc: %v", err)
	}
	mark := sum("png of the buyer's handwriting")
	if r, err := srv.Sign(ctx, &types.MsgSign{Signer: buyer, Id: id, Slot: 0, Hash: doc, MarkHash: mark}); err != nil || r.Complete {
		t.Fatalf("buyer: %v %v", r, err)
	}
	if _, err := srv.Sign(ctx, &types.MsgSign{Signer: buyer, Id: id, Slot: 0, Hash: doc}); !errors.Is(err, types.ErrAlreadySigned) {
		t.Fatalf("double sign: %v", err)
	}
	if _, err := srv.Sign(ctx, &types.MsgSign{Signer: seller, Id: id, Slot: 1, Hash: doc,
		EvidenceType: "efirma-mx", EvidenceHash: sum("cms package")}); err != nil {
		t.Fatal(err)
	}

	// the invitation: a signature for the witness can not be reused by a thief
	sig := ed25519.Sign(priv, types.InviteSignBytes(chainID, id, 2, witness))
	if _, err := srv.Sign(ctx, &types.MsgSign{Signer: thief, Id: id, Slot: 2, Hash: doc, InviteSig: sig}); !errors.Is(err, types.ErrBadInvite) {
		t.Fatalf("front-run: %v", err)
	}
	// the buyer may not take the witness slot too
	bsig := ed25519.Sign(priv, types.InviteSignBytes(chainID, id, 2, buyer))
	if _, err := srv.Sign(ctx, &types.MsgSign{Signer: buyer, Id: id, Slot: 2, Hash: doc, InviteSig: bsig}); !errors.Is(err, types.ErrWrongSigner) {
		t.Fatalf("buyer as witness: %v", err)
	}
	r, err := srv.Sign(ctx, &types.MsgSign{Signer: witness, Id: id, Slot: 2, Hash: doc, InviteSig: sig})
	if err != nil || !r.Complete {
		t.Fatalf("witness: %v %v", r, err)
	}

	got := record(t, ctx, q, id)
	if got.Status != types.STATUS_COMPLETE || got.Slots[2].Signer != witness || string(got.Slots[0].MarkHash) != string(mark) ||
		got.Slots[1].EvidenceType != "efirma-mx" {
		t.Fatalf("record %+v", got)
	}
	// found by the document and in the witness's list
	byHash, _ := q.ByHash(ctx, &types.QueryByHashRequest{Hash: hex.EncodeToString(doc)})
	bySigner, _ := q.BySigner(ctx, &types.QueryByAccountRequest{Address: witness})
	if len(byHash.Records) != 1 || len(bySigner.Records) != 1 {
		t.Fatalf("index: %d %d", len(byHash.Records), len(bySigner.Records))
	}
	// a contract can not be cancelled once complete
	if _, err := srv.Cancel(ctx, &types.MsgCancel{Creator: realtor, Id: id}); !errors.Is(err, types.ErrNotOpen) {
		t.Fatalf("cancel complete: %v", err)
	}
}

func TestDeclineAndExpiry(t *testing.T) {
	ctx, _, srv, q := setup(t)
	res, err := srv.Capture(ctx, &types.MsgCapture{Creator: realtor, Hash: doc, Kind: "contract",
		Slots: []types.SlotSpec{{Signer: buyer}, {Signer: seller}}, Deadline: ctx.BlockTime().Unix() + 3600})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := srv.Decline(ctx, &types.MsgDecline{Signer: seller, Id: res.Id, Slot: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.Sign(ctx, &types.MsgSign{Signer: buyer, Id: res.Id, Slot: 0, Hash: doc}); !errors.Is(err, types.ErrNotOpen) {
		t.Fatalf("sign declined: %v", err)
	}

	res2, _ := srv.Capture(ctx, &types.MsgCapture{Creator: realtor, Hash: doc, Kind: "contract",
		Slots: []types.SlotSpec{{Signer: buyer}}, Deadline: ctx.BlockTime().Unix() + 3600})
	late := ctx.WithBlockTime(ctx.BlockTime().Add(2 * time.Hour))
	if _, err := srv.Sign(late, &types.MsgSign{Signer: buyer, Id: res2.Id, Slot: 0, Hash: doc}); !errors.Is(err, types.ErrExpired) {
		t.Fatalf("late sign: %v", err)
	}
	if got := record(t, late, q, res2.Id); got.Status != types.STATUS_EXPIRED {
		t.Fatalf("status %s", got.Status)
	}
	// a deadline past the module limit is refused
	if _, err := srv.Capture(ctx, &types.MsgCapture{Creator: realtor, Hash: doc, Kind: "contract",
		Slots: []types.SlotSpec{{Signer: buyer}}, Deadline: ctx.BlockTime().Unix() + types.DefaultMaxOpenSeconds + 1}); err == nil {
		t.Fatal("deadline too far accepted")
	}
}

// A parcel or a ticket: no signers, complete at once, rights forwarded.
func TestForwardHistory(t *testing.T) {
	ctx, _, srv, q := setup(t)
	res, err := srv.Capture(ctx, &types.MsgCapture{Creator: seller, Hash: sum("parcel 7731"), Kind: "parcel", Transferable: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := srv.Forward(ctx, &types.MsgForward{Holder: thief, Id: res.Id, To: thief}); !errors.Is(err, types.ErrUnauthorized) {
		t.Fatalf("thief forwarded: %v", err)
	}
	if _, err := srv.Forward(ctx, &types.MsgForward{Holder: seller, Id: res.Id, To: witness}); err != nil {
		t.Fatal(err)
	}
	if _, err := srv.Forward(ctx, &types.MsgForward{Holder: witness, Id: res.Id, To: buyer, NoteHash: sum("delivered")}); err != nil {
		t.Fatal(err)
	}
	got := record(t, ctx, q, res.Id)
	if got.Holder != buyer || got.Forwards != 2 {
		t.Fatalf("record %+v", got)
	}
	fw, _ := q.Forwards(ctx, &types.QueryForwardsRequest{Id: res.Id})
	if len(fw.Forwards) != 2 || fw.Forwards[0].To != witness || fw.Forwards[1].To != buyer {
		t.Fatalf("history %+v", fw.Forwards)
	}
	old, _ := q.ByHolder(ctx, &types.QueryByAccountRequest{Address: seller})
	now, _ := q.ByHolder(ctx, &types.QueryByAccountRequest{Address: buyer})
	if len(old.Records) != 0 || len(now.Records) != 1 {
		t.Fatalf("holder index %d %d", len(old.Records), len(now.Records))
	}

	// a non-transferable record stays put; a revocable one can be revoked
	cert, _ := srv.Capture(ctx, &types.MsgCapture{Creator: realtor, Hash: sum("licence"), Kind: "certificate", Revocable: true})
	if _, err := srv.Forward(ctx, &types.MsgForward{Holder: realtor, Id: cert.Id, To: buyer}); !errors.Is(err, types.ErrNotTransferable) {
		t.Fatalf("forward cert: %v", err)
	}
	if _, err := srv.Revoke(ctx, &types.MsgRevoke{Creator: buyer, Id: cert.Id}); !errors.Is(err, types.ErrUnauthorized) {
		t.Fatalf("stranger revoked: %v", err)
	}
	if _, err := srv.Revoke(ctx, &types.MsgRevoke{Creator: realtor, Id: cert.Id}); err != nil {
		t.Fatal(err)
	}
}

func TestBadInput(t *testing.T) {
	ctx, _, srv, _ := setup(t)
	pub, _, _ := ed25519.GenerateKey(nil)
	cases := []types.MsgCapture{
		{Creator: realtor, Hash: []byte("short"), Kind: "contract"},
		{Creator: realtor, Hash: doc, Kind: "Contract!"},
		{Creator: realtor, Hash: doc, Kind: "contract", Slots: []types.SlotSpec{{Signer: buyer}, {Signer: buyer}}},
		{Creator: realtor, Hash: doc, Kind: "contract", Slots: []types.SlotSpec{{Signer: buyer, InviteKey: pub}}},
		{Creator: realtor, Hash: doc, Kind: "contract", Slots: []types.SlotSpec{{}}},
		{Creator: realtor, Hash: doc, Kind: "contract", Slots: []types.SlotSpec{{InviteKey: pub}, {InviteKey: pub}}},
		{Creator: realtor, Hash: doc, Kind: "contract", Slots: make([]types.SlotSpec, 9)},
	}
	for i, c := range cases {
		if _, err := srv.Capture(ctx, &c); err == nil {
			t.Errorf("case %d accepted", i)
		}
	}
}

func TestGenesisRoundTrip(t *testing.T) {
	ctx, k, srv, _ := setup(t)
	pub, _, _ := ed25519.GenerateKey(nil)
	srv.Capture(ctx, &types.MsgCapture{Creator: realtor, Hash: doc, Kind: "contract", Slots: []types.SlotSpec{{Signer: buyer}, {InviteKey: pub}}})
	res, _ := srv.Capture(ctx, &types.MsgCapture{Creator: seller, Hash: sum("ticket"), Kind: "ticket", Transferable: true})
	srv.Forward(ctx, &types.MsgForward{Holder: seller, Id: res.Id, To: buyer})
	gs, err := k.ExportGenesis(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := gs.Validate(); err != nil {
		t.Fatal(err)
	}
	ctx2, k2, _, q2 := setup(t)
	if err := k2.InitGenesis(ctx2, *gs); err != nil {
		t.Fatal(err)
	}
	gs2, _ := k2.ExportGenesis(ctx2)
	if len(gs2.Records) != 2 || len(gs2.Forwards) != 1 || gs2.NextId != 3 {
		t.Fatalf("genesis %+v", gs2)
	}
	h, _ := q2.ByHolder(ctx2, &types.QueryByAccountRequest{Address: buyer})
	if len(h.Records) != 1 {
		t.Fatalf("holder index after import: %d", len(h.Records))
	}
}

// TestInviteVector pins the invitation bytes and signature that the
// TypeScript SDK (capture/ts) must reproduce.
func TestInviteVector(t *testing.T) {
	seed := make([]byte, 32)
	for i := range seed {
		seed[i] = byte(i)
	}
	priv := ed25519.NewKeyFromSeed(seed)
	msg := types.InviteSignBytes("kaptra-testnet-1", 42, 2, "kptr1witness")
	sig := ed25519.Sign(priv, msg)
	const wantMsg = "09e6fc74ccd3aa5f8192c11252c52613affda3a5c28ff3637faccf19c2c8db45"
	const wantSig = "6e0c71eaa4c7491623d9f3a263b6b280325274124456f5e9bac2ec274ecae36cf924492bc30dae60f0660772d887d030c2d89c92be6dd4fd56b955e9be122505"
	if hex.EncodeToString(msg) != wantMsg || hex.EncodeToString(sig) != wantSig {
		t.Fatalf("pub %x\nmsg %x\nsig %x", priv.Public(), msg, sig)
	}
}
