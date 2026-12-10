// Command kaptra-mm is a market-making bot for the Kaptra test network.
//
// It keeps a ladder of buy and sell limit orders around a fair price on the
// order book (x/orderbook) and, from a second account, trades small amounts
// against it now and then, so the test exchange has a live order book, trades
// and candles before real traders arrive. The fair price follows the dex pool
// of the pair when there is one, otherwise --anchor; around it the price drifts slowly.
//
// Everything it trades is test money: the bot funds its two accounts from the
// faucet key. Run it on the server next to a node:
//
//	kaptra-mm --node tcp://127.0.0.1:26657 --chain-id kaptra-testnet-1 \
//	          --home /var/lib/kaptra-mm --funder-home /var/lib/kaptra/node0 --funder faucet \
//	          --market ukptr,uusdc,0.10
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"math"
	"math/rand"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	sdkmath "cosmossdk.io/math"

	dbm "github.com/cosmos/cosmos-db"

	sdklog "cosmossdk.io/log"
	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/client/tx"
	"github.com/cosmos/cosmos-sdk/crypto/hd"
	"github.com/cosmos/cosmos-sdk/crypto/keyring"
	simtestutil "github.com/cosmos/cosmos-sdk/testutil/sims"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/tx/signing"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"

	"github.com/kaptra-xyz/kaptra/app"
	dextypes "github.com/kaptra-xyz/kaptra/x/dex/types"
	obtypes "github.com/kaptra-xyz/kaptra/x/orderbook/types"
)

type marketCfg struct {
	Base, Quote  string
	Anchor       float64 // raw price: quote units per base unit
	Vol          float64 // random walk per round
	Spread, Step float64 // ladder shape
	FollowBTC    bool    // TEST NETWORK ONLY: anchor moves with the bitcoin price
	Cross        string  // TEST NETWORK ONLY: quote coin ticker; fair = KPTR/USDC fair / coin USD price
	QuoteDec     int     // decimals of the quote denom (cross markets)
	Fund         int64   // raw quote amount each bot account keeps (0: the default)
}

type multiFlag []string

func (m *multiFlag) String() string     { return strings.Join(*m, " ") }
func (m *multiFlag) Set(s string) error { *m = append(*m, s); return nil }

func main() {
	node := flag.String("node", "tcp://127.0.0.1:26657", "CometBFT RPC of a node")
	chainID := flag.String("chain-id", "kaptra-testnet-1", "chain id")
	home := flag.String("home", "./mm-home", "keyring directory of the bot (keyring backend test)")
	funderHome := flag.String("funder-home", "", "keyring directory of the account that funds the bot (empty: no funding)")
	funder := flag.String("funder", "faucet", "key name of the funding account")
	gasPrice := flag.Float64("gas-price", 0.0025, "gas price in ukptr")
	every := flag.Duration("every", 6*time.Second, "how often to refresh the quotes")
	levels := flag.Int("levels", 8, "price levels on each side")
	spread := flag.Float64("spread", 0.001, "distance of the first level from the fair price (0.001 = 0.1%)")
	step := flag.Float64("step", 0.0015, "distance between levels")
	size := flag.Float64("size", 2000, "base display units per level (average)")
	takeProb := flag.Float64("take", 0.85, "chance per round that the taker account trades")
	vol := flag.Float64("vol", 0.0008, "random walk of the fair price per round when there is no pool")
	followBeta := flag.Float64("follow-beta", 1.0, "for markets with the btc option: share of the bitcoin move to copy (0.5 = half)")
	followEvery := flag.Duration("follow-every", 30*time.Second, "for markets with the btc option: how often to read the bitcoin price")
	var markets multiFlag
	flag.Var(&markets, "market", "base,quote,anchor[,options] (anchor: raw price, quote units per base unit); repeatable. "+
		"Options: vol=, spread=, step= (override the flags for this market), btc "+
		"(TEST NETWORKS ONLY: the anchor copies the bitcoin price moves), x=COIN qdec=N fund=RAW "+
		"(TEST NETWORKS ONLY: KPTR/COIN at the cross rate of KPTR/USDC and the real COIN price). Default ukptr,uusdc,0.10")
	flag.Parse()
	if len(markets) == 0 {
		markets = multiFlag{"ukptr,uusdc,0.10"}
	}
	var cfgs []marketCfg
	follow := false
	for _, s := range markets {
		p := strings.Split(s, ",")
		if len(p) < 3 {
			log.Fatalf("bad --market %q, want base,quote,anchor[,options]", s)
		}
		a, err := strconv.ParseFloat(p[2], 64)
		if err != nil || a <= 0 {
			log.Fatalf("bad anchor in %q", s)
		}
		m := marketCfg{Base: p[0], Quote: p[1], Anchor: a, Vol: *vol, Spread: *spread, Step: *step}
		for _, o := range p[3:] {
			if o == "btc" {
				m.FollowBTC, follow = true, true
				continue
			}
			k, v, ok := strings.Cut(o, "=")
			if k == "x" && ok {
				if _, known := coingeckoIDs[v]; !known {
					log.Fatalf("unknown coin %q in --market %q", v, s)
				}
				m.Cross, follow = v, true
				continue
			}
			if (k == "qdec" || k == "fund") && ok {
				n, err := strconv.ParseInt(v, 10, 64)
				if err != nil || n < 0 || (k == "qdec" && n > 18) {
					log.Fatalf("bad option %q in --market %q", o, s)
				}
				if k == "qdec" {
					m.QuoteDec = int(n)
				} else {
					m.Fund = n
				}
				continue
			}
			f, err := strconv.ParseFloat(v, 64)
			if !ok || err != nil || f < 0 || f >= 1 {
				log.Fatalf("bad option %q in --market %q", o, s)
			}
			switch k {
			case "vol":
				m.Vol = f
			case "spread":
				m.Spread = f
			case "step":
				m.Step = f
			default:
				log.Fatalf("unknown option %q in --market %q", k, s)
			}
		}
		cfgs = append(cfgs, m)
	}
	if follow && !strings.Contains(*chainID, "test") && !strings.Contains(*chainID, "local") {
		log.Fatalf("the btc and x= options are for test networks only, not %s", *chainID)
	}

	b, err := newBot(*node, *chainID, *home, *gasPrice)
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if *funderHome != "" {
		fk, err := keyring.New("kaptra", keyring.BackendTest, *funderHome, nil, b.cctx.Codec)
		if err != nil {
			log.Fatal(err)
		}
		b.funderKr, b.funderName = fk, *funder
	}
	if follow {
		syms := []string{"BTC"}
		for _, m := range cfgs {
			if m.Cross != "" && m.Cross != "BTC" {
				syms = append(syms, m.Cross)
			}
		}
		b.follow = newPriceFeed(syms, *followBeta, filepath.Join(*home, "btc-base"))
		go b.follow.run(ctx, *followEvery)
		log.Printf("following real prices of %v (test network only)", syms)
	}
	rng := rand.New(rand.NewSource(time.Now().UnixNano()))
	state := map[string]float64{}
	round := 0
	log.Printf("kaptra-mm: maker %s, taker %s, %d market(s)", b.makerAddr, b.takerAddr, len(cfgs))
	for ctx.Err() == nil {
		if round%20 == 0 {
			if err := b.fund(ctx, cfgs); err != nil {
				log.Printf("funding: %v", err)
			}
		}
		for _, m := range cfgs {
			if err := b.round(ctx, rng, m, state, *levels, *size, *takeProb); err != nil {
				log.Printf("%s/%s: %v", m.Base, m.Quote, err)
			}
		}
		round++
		select {
		case <-ctx.Done():
		case <-time.After(*every):
		}
	}
	// leave the book clean
	cctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	_, _ = b.send(cctx, "mm-maker", &obtypes.MsgCancelOrders{Owner: b.makerAddr.String(), All: true})
	log.Print("stopped, orders cancelled")
}

type bot struct {
	follow     *priceFeed
	cctx       client.Context
	txf        tx.Factory
	kr         keyring.Keyring
	gasPrice   float64
	makerAddr  sdk.AccAddress
	takerAddr  sdk.AccAddress
	funderKr   keyring.Keyring
	funderName string
}

func newBot(node, chainID, home string, gasPrice float64) (*bot, error) {
	tempApp := app.NewKaptraApp(sdklog.NewNopLogger(), dbm.NewMemDB(), nil, true, simtestutil.NewAppOptionsWithFlagHome(os.TempDir()))
	rpc, err := client.NewClientFromNode(node)
	if err != nil {
		return nil, err
	}
	kr, err := keyring.New("kaptra", keyring.BackendTest, home, nil, tempApp.AppCodec())
	if err != nil {
		return nil, err
	}
	cctx := client.Context{}.
		WithCodec(tempApp.AppCodec()).
		WithInterfaceRegistry(tempApp.InterfaceRegistry()).
		WithTxConfig(tempApp.TxConfig()).
		WithLegacyAmino(tempApp.LegacyAmino()).
		WithAccountRetriever(authtypes.AccountRetriever{}).
		WithChainID(chainID).
		WithClient(rpc).
		WithNodeURI(node).
		WithKeyring(kr).
		WithBroadcastMode("sync")
	b := &bot{cctx: cctx, kr: kr, gasPrice: gasPrice}
	b.txf = tx.Factory{}.
		WithChainID(chainID).
		WithKeybase(kr).
		WithTxConfig(cctx.TxConfig).
		WithAccountRetriever(cctx.AccountRetriever).
		WithSignMode(signing.SignMode_SIGN_MODE_DIRECT).
		WithGasAdjustment(1.5).
		WithSimulateAndExecute(true)
	for _, name := range []string{"mm-maker", "mm-taker"} {
		if _, err := kr.Key(name); err != nil {
			if _, _, err := kr.NewMnemonic(name, keyring.English, sdk.FullFundraiserPath, keyring.DefaultBIP39Passphrase, hd.Secp256k1); err != nil {
				return nil, err
			}
		}
	}
	b.makerAddr = b.addr(kr, "mm-maker")
	b.takerAddr = b.addr(kr, "mm-taker")
	return b, nil
}

func (b *bot) addr(kr keyring.Keyring, name string) sdk.AccAddress {
	rec, err := kr.Key(name)
	if err != nil {
		log.Fatal(err)
	}
	a, err := rec.GetAddress()
	if err != nil {
		log.Fatal(err)
	}
	return a
}

// sendWith signs msgs with a key, broadcasts and waits for the block.
func (b *bot) sendWith(ctx context.Context, kr keyring.Keyring, name string, msgs ...sdk.Msg) (*sdk.TxResponse, error) {
	from := b.addr(kr, name)
	cctx := b.cctx.WithKeyring(kr).WithFromAddress(from).WithFromName(name)
	num, seq, err := cctx.AccountRetriever.GetAccountNumberSequence(cctx, from)
	if err != nil {
		return nil, fmt.Errorf("account %s: %w", from, err)
	}
	txf := b.txf.WithKeybase(kr).WithFromName(name).WithAccountNumber(num).WithSequence(seq)
	_, gas, err := tx.CalculateGas(cctx, txf, msgs...)
	if err != nil {
		return nil, fmt.Errorf("simulate: %w", err)
	}
	fee := sdk.NewCoins(sdk.NewCoin(app.BondDenom, sdkmath.NewInt(int64(math.Ceil(float64(gas)*b.gasPrice))+1)))
	txf = txf.WithGas(gas).WithFees(fee.String())
	builder, err := txf.BuildUnsignedTx(msgs...)
	if err != nil {
		return nil, err
	}
	if err := tx.Sign(ctx, txf, name, builder, true); err != nil {
		return nil, err
	}
	bz, err := cctx.TxConfig.TxEncoder()(builder.GetTx())
	if err != nil {
		return nil, err
	}
	res, err := cctx.BroadcastTxSync(bz)
	if err != nil {
		return nil, err
	}
	if res.Code != 0 {
		return res, errors.New(res.RawLog)
	}
	hash, _ := hexBytes(res.TxHash)
	deadline := time.Now().Add(25 * time.Second)
	for time.Now().Before(deadline) {
		r, err := cctx.Client.Tx(ctx, hash, false)
		if err == nil {
			if r.TxResult.Code != 0 {
				return res, errors.New(r.TxResult.Log)
			}
			return res, nil
		}
		select {
		case <-ctx.Done():
			return res, ctx.Err()
		case <-time.After(700 * time.Millisecond):
		}
	}
	return res, fmt.Errorf("tx %s not in a block after 25s", res.TxHash)
}

func (b *bot) send(ctx context.Context, name string, msgs ...sdk.Msg) (*sdk.TxResponse, error) {
	return b.sendWith(ctx, b.kr, name, msgs...)
}

func hexBytes(s string) ([]byte, error) {
	out := make([]byte, len(s)/2)
	for i := range out {
		v, err := strconv.ParseUint(s[2*i:2*i+2], 16, 8)
		if err != nil {
			return nil, err
		}
		out[i] = byte(v)
	}
	return out, nil
}

func (b *bot) balance(ctx context.Context, addr sdk.AccAddress, denom string) sdkmath.Int {
	q := banktypes.NewQueryClient(b.cctx)
	r, err := q.Balance(ctx, &banktypes.QueryBalanceRequest{Address: addr.String(), Denom: denom})
	if err != nil || r.Balance == nil {
		return sdkmath.ZeroInt()
	}
	return r.Balance.Amount
}

// fund tops the bot accounts up from the faucet key when they run low.
func (b *bot) fund(ctx context.Context, cfgs []marketCfg) error {
	if b.funderKr == nil {
		return nil
	}
	// what each account should hold: base worth ~100 levels, quote to match
	want := map[string]sdkmath.Int{}
	for _, m := range cfgs {
		for _, d := range []string{m.Base, m.Quote} {
			if _, set := want[d]; !set {
				want[d] = sdkmath.NewInt(200_000_000_000) // 200,000 display units at 6 decimals
			}
		}
		if m.Fund > 0 {
			want[m.Quote] = sdkmath.NewInt(m.Fund)
		}
	}
	want[app.BondDenom] = sdkmath.NewInt(300_000_000_000)
	var msgs []sdk.Msg
	from := b.addr(b.funderKr, b.funderName)
	// skip coins the funder does not have (yet), so the rest still arrives
	for d, w := range want {
		if b.balance(ctx, from, d).LT(w.MulRaw(2)) {
			delete(want, d)
		}
	}
	for _, to := range []sdk.AccAddress{b.makerAddr, b.takerAddr} {
		var coins sdk.Coins
		for d, w := range want {
			have := b.balance(ctx, to, d)
			if have.LT(w.QuoRaw(4)) {
				coins = coins.Add(sdk.NewCoin(d, w.Sub(have)))
			}
		}
		if !coins.IsZero() {
			msgs = append(msgs, banktypes.NewMsgSend(from, to, coins))
		}
	}
	if len(msgs) == 0 {
		return nil
	}
	if _, err := b.sendWith(ctx, b.funderKr, b.funderName, msgs...); err != nil {
		return err
	}
	log.Printf("funded the bot accounts from %s", from)
	return nil
}

// fair is the price the bot quotes around: a slow random walk pulled back to
// an anchor, which is the pool price when the pair has a pool (so the book
// stays close to the pool) and --market's anchor otherwise. With the btc option
// (test networks only) the anchor is --market's anchor moved by the bitcoin price.
func (b *bot) fair(ctx context.Context, rng *rand.Rand, m marketCfg, state map[string]float64) float64 {
	anchor := m.Anchor
	q := dextypes.NewQueryClient(b.cctx)
	if m.Cross != "" {
		// cross rate: the bot's own KPTR/USDC fair price over the coin's USD price
		coin := b.follow.price(m.Cross)
		ref, ok := state[m.Base+"|uusdc"]
		if coin <= 0 || !ok {
			return 0 // no price yet: skip this round
		}
		anchor = ref / coin * math.Pow10(m.QuoteDec-6)
	} else if m.FollowBTC && b.follow != nil {
		// following bitcoin: the --market anchor moved by the bitcoin %, the pool is ignored
		anchor = m.Anchor * b.follow.factor()
	} else if r, err := q.PoolByDenoms(ctx, &dextypes.QueryPoolByDenomsRequest{DenomA: m.Base, DenomB: m.Quote}); err == nil {
		p := r.Pool
		ra, _ := p.ReserveA.ToLegacyDec().Float64()
		rb, _ := p.ReserveB.ToLegacyDec().Float64()
		if ra > 0 && rb > 0 {
			if p.DenomA == m.Base {
				anchor = rb / ra
			} else {
				anchor = ra / rb
			}
		}
	}
	k := m.Base + "|" + m.Quote
	cur, ok := state[k]
	if !ok {
		cur = anchor
	}
	drift := 0.05 * math.Log(anchor/cur) // mean reversion
	cur *= math.Exp(drift + m.Vol*rng.NormFloat64())
	state[k] = cur
	return cur
}

func decOf(p float64) sdkmath.LegacyDec {
	s := strconv.FormatFloat(p, 'f', 12, 64)
	d, err := sdkmath.LegacyNewDecFromStr(s)
	if err != nil {
		return sdkmath.LegacyZeroDec()
	}
	return d
}

func (b *bot) round(ctx context.Context, rng *rand.Rand, m marketCfg, state map[string]float64,
	levels int, size, takeProb float64,
) error {
	k := m.Base + "|" + m.Quote + "|prev"
	prev := state[k]
	fair := b.fair(ctx, rng, m, state)
	if fair <= 0 {
		return nil
	}
	state[k] = fair
	spread, step := m.Spread, m.Step
	unit := 1e6 // base units per display unit (6 decimals)
	msgs := []sdk.Msg{&obtypes.MsgCancelOrders{Owner: b.makerAddr.String(), All: true, BaseDenom: m.Base, QuoteDenom: m.Quote}}
	for i := 0; i < levels; i++ {
		off := spread + float64(i)*step
		for _, side := range []obtypes.Side{obtypes.SIDE_BUY, obtypes.SIDE_SELL} {
			p := fair * (1 - off)
			if side == obtypes.SIDE_SELL {
				p = fair * (1 + off)
			}
			qty := size * unit * (0.4 + 1.2*rng.Float64()) * (1 + 0.15*float64(i))
			msgs = append(msgs, &obtypes.MsgPlaceOrder{
				Owner: b.makerAddr.String(), BaseDenom: m.Base, QuoteDenom: m.Quote, Side: side,
				Price: decOf(p), Quantity: sdkmath.NewInt(int64(qty)), TimeInForce: obtypes.TIME_IN_FORCE_GTC,
			})
		}
	}
	if _, err := b.send(ctx, "mm-maker", msgs...); err != nil {
		return fmt.Errorf("quote: %w", err)
	}
	if rng.Float64() > takeProb {
		return nil
	}
	// The taker mostly trades with the move of the fair price (buys at the ask when it went up,
	// sells at the bid when it went down), so the last price walks in small steps with the fair
	// price instead of jumping between bid and ask. It leans to what it holds too much of only
	// when it runs low, so it never runs dry.
	baseVal, _ := b.balance(ctx, b.takerAddr, m.Base).ToLegacyDec().Float64()
	quoteVal, _ := b.balance(ctx, b.takerAddr, m.Quote).ToLegacyDec().Float64()
	share := baseVal * fair / (baseVal*fair + quoteVal + 1)
	buy := takerBuys(rng, prev, fair, share)
	side, limit := obtypes.SIDE_BUY, fair*(1+spread+step)
	if !buy {
		side, limit = obtypes.SIDE_SELL, fair*(1-spread-step)
	}
	// small, mostly within the first level
	qty := size * unit * (0.05 + 0.35*rng.ExpFloat64())
	_, err := b.send(ctx, "mm-taker", &obtypes.MsgPlaceOrder{
		Owner: b.takerAddr.String(), BaseDenom: m.Base, QuoteDenom: m.Quote, Side: side,
		Price: decOf(limit), Quantity: sdkmath.NewInt(int64(qty)), TimeInForce: obtypes.TIME_IN_FORCE_IOC,
	})
	if err != nil {
		return fmt.Errorf("take: %w", err)
	}
	return nil
}

// takerBuys picks the taker's side: with the move of the fair price most of the time, at random
// when it did not move, and towards balance when one side of its inventory is nearly used up (under 3%).
func takerBuys(rng *rand.Rand, prev, fair, baseShare float64) bool {
	switch {
	case baseShare > 0.97:
		return false
	case baseShare < 0.03:
		return true
	}
	if prev > 0 && fair != prev {
		up := fair > prev
		if rng.Float64() < 0.8 {
			return up
		}
		return !up
	}
	return rng.Float64() < 0.5
}
