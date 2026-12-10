// Load test for the public endpoints, see docs/load-test.md:
//
//	go run ./scripts/loadtest -base http://127.0.0.1 -explorer 500 -trade 500 -d 120s -addrs /tmp/addrs
//
// Simulated visitors of the Kaptra apps, through nginx, as the browser pages do it.
//
//	explorer: home page refresh every 6 s (status, blockchain, recent txs by height, emission, payments count, validators once)
//	trade:    WebSocket (ticker, orderbook, trades, candles) + the page's polling;
//	          "old" = before this change (every market trade reloads my orders, 20 s balances),
//	          "new" = after (only my own trades, 30 s balances, 10 s positions)
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

var (
	base     = flag.String("base", "http://127.0.0.1", "nginx address")
	nExp     = flag.Int("explorer", 500, "explorer visitors")
	nTrade   = flag.Int("trade", 500, "trade visitors (half with a wallet)")
	dur      = flag.Duration("d", 120*time.Second, "test length")
	mode     = flag.String("mode", "new", "old | new page behaviour")
	ramp     = flag.Duration("ramp", 20*time.Second, "time to bring all visitors in")
	addrFile = flag.String("addrs", "", "file with wallet addresses, one per line")
	domain   = flag.String("domain", "kaptra.test", "site domain: requests go to rpc., api. and trade. of it (Host header)")
)

type stat struct {
	mu   sync.Mutex
	lat  map[string][]time.Duration
	errs map[string]int
}

var st = stat{lat: map[string][]time.Duration{}, errs: map[string]int{}}
var reqs, wsMsgs, wsOpen, wsFail int64
var stop = make(chan struct{})

var hc = &http.Client{Timeout: 15 * time.Second, Transport: &http.Transport{
	MaxIdleConns: 4000, MaxIdleConnsPerHost: 4000, IdleConnTimeout: 60 * time.Second,
	DialContext: (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
}}

func get(ip, host, kind, path string, out any) error {
	req, _ := http.NewRequest("GET", *base+path, nil)
	req.Host = host
	req.Header.Set("CF-Connecting-IP", ip)
	t := time.Now()
	r, err := hc.Do(req)
	atomic.AddInt64(&reqs, 1)
	d := time.Since(t)
	st.mu.Lock()
	defer st.mu.Unlock()
	if err != nil {
		st.errs[kind+" net"]++
		return err
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	st.lat[kind] = append(st.lat[kind], d)
	if r.StatusCode != 200 {
		st.errs[fmt.Sprintf("%s %d", kind, r.StatusCode)]++
		return fmt.Errorf("%d", r.StatusCode)
	}
	if out != nil {
		return json.Unmarshal(b, out)
	}
	return nil
}

func sleep(d time.Duration) bool {
	select {
	case <-stop:
		return false
	case <-time.After(d):
		return true
	}
}

// ------------------------------------------------------------------ explorer
func explorer(ip string) {
	q := url.QueryEscape
	get(ip, "api."+*domain, "rest validators", "/cosmos/staking/v1beta1/validators?pagination.limit=300", nil)
	get(ip, "api."+*domain, "rest module_accounts", "/cosmos/auth/v1beta1/module_accounts", nil)
	lastPaid := time.Time{}
	for {
		var s struct {
			Result struct {
				SyncInfo struct {
					H string `json:"latest_block_height"`
				} `json:"sync_info"`
			} `json:"result"`
		}
		var wg sync.WaitGroup
		do := func(f func()) { wg.Add(1); go func() { defer wg.Done(); f() }() }
		do(func() { get(ip, "rpc."+*domain, "rpc status", "/status", nil) })
		do(func() { get(ip, "rpc."+*domain, "rpc blockchain", "/blockchain", nil) })
		do(func() {
			get(ip, "rpc."+*domain, "rpc abci_query", "/abci_query?path="+q(`"/kaptra.emission.v1.Query/Status"`), nil)
		})
		if *mode == "old" || time.Since(lastPaid) > time.Minute {
			lastPaid = time.Now()
			do(func() {
				get(ip, "api."+*domain, "rest txs search", "/cosmos/tx/v1beta1/txs?query="+q("invoice_paid.merchant EXISTS")+"&order_by=ORDER_BY_DESC&page=1&limit=1", nil)
			})
		}
		do(func() { // recentTxs(10)
			if get(ip, "rpc."+*domain, "rpc status", "/status", &s) != nil {
				return
			}
			var top int
			fmt.Sscan(s.Result.SyncInfo.H, &top)
			var found []int
			for calls := 0; len(found) < 10 && top > 0 && calls < 40; {
				var r struct {
					Result struct {
						Metas []struct {
							NumTxs string `json:"num_txs"`
							Header struct {
								Height string `json:"height"`
							} `json:"header"`
						} `json:"block_metas"`
					} `json:"result"`
				}
				min := top - 19
				if min < 1 {
					min = 1
				}
				calls++
				if get(ip, "rpc."+*domain, "rpc blockchain range", fmt.Sprintf("/blockchain?minHeight=%d&maxHeight=%d", min, top), &r) != nil {
					return
				}
				for _, m := range r.Result.Metas {
					if m.NumTxs != "0" {
						var h int
						fmt.Sscan(m.Header.Height, &h)
						found = append(found, h)
					}
				}
				top = min - 1
			}
			var w2 sync.WaitGroup
			for i, h := range found {
				if i >= 10 {
					break
				}
				w2.Add(1)
				go func(h int) {
					defer w2.Done()
					get(ip, "api."+*domain, "rest txs by height", "/cosmos/tx/v1beta1/txs?query="+q(fmt.Sprintf("tx.height=%d", h))+"&limit=100", nil)
				}(h)
			}
			w2.Wait()
		})
		wg.Wait()
		if !sleep(6 * time.Second) {
			return
		}
	}
}

// ------------------------------------------------------------------ trade
func trade(ip, addr string) {
	hdr := http.Header{"Host": {"trade." + *domain}, "CF-Connecting-IP": {ip}}
	d := websocket.Dialer{HandshakeTimeout: 10 * time.Second}
	u := strings.Replace(*base, "http", "ws", 1) + "/ws"
	c, _, err := d.Dial(u, hdr)
	if err != nil {
		atomic.AddInt64(&wsFail, 1)
		st.mu.Lock()
		st.errs["ws dial"]++
		st.mu.Unlock()
		return
	}
	atomic.AddInt64(&wsOpen, 1)
	defer c.Close()
	mk := "KPTR-USDC"
	get(ip, "trade."+*domain, "api markets", "/api/v1/markets", nil)
	get(ip, "trade."+*domain, "api orderbook", "/api/v1/orderbook?market="+mk, nil)
	get(ip, "trade."+*domain, "api trades", "/api/v1/trades?market="+mk+"&limit=80", nil)
	get(ip, "trade."+*domain, "api candles", "/api/v1/candles?market="+mk+"&interval=15m", nil)
	for _, ch := range []string{"ticker", "orderbook", "trades"} {
		c.WriteJSON(map[string]string{"op": "subscribe", "channel": ch, "market": mk})
	}
	c.WriteJSON(map[string]string{"op": "subscribe", "channel": "candles", "market": mk, "interval": "15m"})
	mine := func() { // refreshMine (positions tab) + loadMyOrders
		get(ip, "trade."+*domain, "api trades owner", "/api/v1/trades?owner="+addr+"&limit=200", nil)
		get(ip, "trade."+*domain, "api orders owner", "/api/v1/orders?owner="+addr+"&market="+mk, nil)
		get(ip, "api."+*domain, "rest stop_orders", "/kaptra/orderbook/v1/stop_orders?owner="+addr, nil)
	}
	bal := func() {
		for _, dn := range []string{"ukptr", "uusdc"} {
			get(ip, "api."+*domain, "rest balance", "/cosmos/bank/v1beta1/balances/"+addr+"/by_denom?denom="+dn, nil)
		}
	}
	if addr != "" {
		bal()
		mine()
	}
	trades := make(chan bool, 64)
	go func() {
		for {
			_, b, err := c.ReadMessage()
			if err != nil {
				close(trades)
				return
			}
			atomic.AddInt64(&wsMsgs, 1)
			if strings.Contains(string(b[:min(len(b), 40)]), `"trades"`) && !strings.Contains(string(b), `"snapshot":true`) {
				select {
				case trades <- strings.Contains(string(b), addr) && addr != "":
				default:
				}
			}
		}
	}()
	slowEvery := 20 * time.Second
	if *mode == "new" {
		slowEvery = 30 * time.Second
	}
	slow := time.NewTicker(slowEvery)
	defer slow.Stop()
	var pnlAt time.Time
	for {
		select {
		case <-stop:
			return
		case <-slow.C:
			get(ip, "trade."+*domain, "api markets", "/api/v1/markets", nil)
			if addr != "" {
				bal()
				if *mode == "new" {
					mine()
				}
			}
		case isMine, ok := <-trades:
			if !ok {
				st.mu.Lock()
				st.errs["ws closed"]++
				st.mu.Unlock()
				return
			}
			if addr == "" {
				continue
			}
			if *mode == "old" || isMine {
				mine()
				get(ip, "trade."+*domain, "api orders owner", "/api/v1/orders?owner="+addr+"&market="+mk, nil)
				get(ip, "api."+*domain, "rest stop_orders", "/kaptra/orderbook/v1/stop_orders?owner="+addr, nil)
			} else if time.Since(pnlAt) > 10*time.Second {
				pnlAt = time.Now()
				get(ip, "trade."+*domain, "api trades owner", "/api/v1/trades?owner="+addr+"&limit=200", nil)
			}
		}
	}
}

func pct(a []time.Duration, p float64) time.Duration {
	if len(a) == 0 {
		return 0
	}
	return a[int(float64(len(a)-1)*p)]
}

func main() {
	flag.Parse()
	var addrs []string
	if *addrFile != "" {
		b, _ := os.ReadFile(*addrFile)
		for _, l := range strings.Fields(string(b)) {
			addrs = append(addrs, l)
		}
	}
	var wg sync.WaitGroup
	total := *nExp + *nTrade
	step := *ramp / time.Duration(max(total, 1))
	start := time.Now()
	go func() {
		for i := 0; i < total; i++ {
			wg.Add(1)
			ip := fmt.Sprintf("10.%d.%d.%d", i>>16&255, i>>8&255, i&255+1)
			if i%2 == 0 && i/2 < *nExp || i/2 >= *nTrade {
				go func() { defer wg.Done(); explorer(ip) }()
			} else {
				a := ""
				if len(addrs) > 0 && i%4 == 1 {
					a = addrs[rand.Intn(len(addrs))]
				}
				go func() { defer wg.Done(); trade(ip, a) }()
			}
			time.Sleep(step)
		}
	}()
	tick := time.NewTicker(10 * time.Second)
	var last int64
	end := time.After(*dur)
loop:
	for {
		select {
		case <-tick.C:
			n := atomic.LoadInt64(&reqs)
			fmt.Printf("t=%3.0fs  %6.1f req/s  ws open %d  ws msgs %d\n", time.Since(start).Seconds(), float64(n-last)/10, atomic.LoadInt64(&wsOpen), atomic.LoadInt64(&wsMsgs))
			last = n
		case <-end:
			break loop
		}
	}
	close(stop)
	el := time.Since(start)
	fmt.Printf("\n%s mode, %d explorer + %d trade visitors, %s, %d requests (%.0f/s), ws msgs %d, ws failed %d\n",
		*mode, *nExp, *nTrade, el.Round(time.Second), reqs, float64(reqs)/el.Seconds(), wsMsgs, wsFail)
	st.mu.Lock()
	keys := make([]string, 0, len(st.lat))
	var all []time.Duration
	for k := range st.lat {
		keys = append(keys, k)
		all = append(all, st.lat[k]...)
	}
	sort.Strings(keys)
	fmt.Printf("%-24s %7s %8s %8s %8s\n", "request", "count", "p50", "p95", "p99")
	for _, k := range keys {
		a := st.lat[k]
		sort.Slice(a, func(i, j int) bool { return a[i] < a[j] })
		fmt.Printf("%-24s %7d %8s %8s %8s\n", k, len(a), pct(a, .5).Round(time.Millisecond), pct(a, .95).Round(time.Millisecond), pct(a, .99).Round(time.Millisecond))
	}
	sort.Slice(all, func(i, j int) bool { return all[i] < all[j] })
	fmt.Printf("%-24s %7d %8s %8s %8s\n", "ALL", len(all), pct(all, .5).Round(time.Millisecond), pct(all, .95).Round(time.Millisecond), pct(all, .99).Round(time.Millisecond))
	fmt.Println("errors:", st.errs)
}
