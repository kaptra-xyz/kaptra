package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Hub fans out market updates to WebSocket clients.
//
// A client sends {"op":"subscribe","channel":"trades","market":"KPTR-USDC"}
// (channels: trades, orderbook, ticker, candles with "interval", blocks) and
// gets a snapshot at once, then an update after every block that touches the
// market. {"op":"unsubscribe", ...} stops it, {"op":"ping"} answers "pong".
type Hub struct {
	mu      sync.Mutex
	clients map[*client]bool
}

type client struct {
	conn *websocket.Conn
	send chan []byte
	done chan struct{}
	mu   sync.Mutex
	subs map[string]sub
}

type sub struct {
	Channel  string `json:"channel"`
	Market   string `json:"market,omitempty"`
	Interval string `json:"interval,omitempty"`
	key      string // market key once resolved
}

func (s sub) id() string { return s.Channel + "|" + s.key + "|" + s.Interval }

func NewHub() *Hub { return &Hub{clients: map[*client]bool{}} }

var upgrader = websocket.Upgrader{
	ReadBufferSize: 4096, WriteBufferSize: 16384,
	CheckOrigin: func(*http.Request) bool { return true }, // public read-only data
}

const maxClients = 2000

func (h *Hub) Serve(m *Market) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		n := len(h.clients)
		h.mu.Unlock()
		if n >= maxClients {
			apiError(w, http.StatusServiceUnavailable, "too many connections")
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		c := &client{conn: conn, send: make(chan []byte, 256), done: make(chan struct{}), subs: map[string]sub{}}
		h.mu.Lock()
		h.clients[c] = true
		h.mu.Unlock()
		go c.writer()
		c.reader(h, m)
	}
}

func (c *client) writer() {
	ping := time.NewTicker(25 * time.Second)
	defer func() { ping.Stop(); _ = c.conn.Close() }()
	for {
		select {
		case <-c.done:
			return
		case msg := <-c.send:
			_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.conn.WriteMessage(websocket.TextMessage, msg); err != nil {
				return
			}
		case <-ping.C:
			_ = c.conn.SetWriteDeadline(time.Now().Add(10 * time.Second))
			if err := c.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

// push queues a message; a client that does not read is dropped.
func (c *client) push(v any) {
	bz, err := json.Marshal(v)
	if err != nil {
		return
	}
	select {
	case <-c.done:
	case c.send <- bz:
	default:
		_ = c.conn.Close()
	}
}

func (c *client) reader(h *Hub, m *Market) {
	defer func() {
		h.mu.Lock()
		delete(h.clients, c)
		h.mu.Unlock()
		close(c.done)
	}()
	c.conn.SetReadLimit(4096)
	_ = c.conn.SetReadDeadline(time.Now().Add(70 * time.Second))
	c.conn.SetPongHandler(func(string) error { return c.conn.SetReadDeadline(time.Now().Add(70 * time.Second)) })
	for {
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			return
		}
		_ = c.conn.SetReadDeadline(time.Now().Add(70 * time.Second))
		var req struct {
			Op string `json:"op"`
			sub
		}
		if json.Unmarshal(data, &req) != nil {
			c.push(map[string]any{"type": "error", "error": "send JSON: {\"op\":\"subscribe\",\"channel\":\"trades\",\"market\":\"KPTR-USDC\"}"})
			continue
		}
		switch req.Op {
		case "ping":
			c.push(map[string]any{"type": "pong", "time": time.Now().UnixMilli()})
		case "subscribe", "unsubscribe":
			s, errMsg := m.resolveSub(req.sub)
			if errMsg != "" {
				c.push(map[string]any{"type": "error", "error": errMsg, "request": req.sub})
				continue
			}
			c.mu.Lock()
			if req.Op == "subscribe" {
				if len(c.subs) >= 50 {
					c.mu.Unlock()
					c.push(map[string]any{"type": "error", "error": "at most 50 subscriptions"})
					continue
				}
				c.subs[s.id()] = s
			} else {
				delete(c.subs, s.id())
			}
			c.mu.Unlock()
			c.push(map[string]any{"type": req.Op + "d", "channel": s.Channel, "market": s.Market, "interval": s.Interval})
			if req.Op == "subscribe" {
				if snap := m.snapshot(context.Background(), s, nil); snap != nil {
					c.push(snap)
				}
			}
		default:
			c.push(map[string]any{"type": "error", "error": "op must be subscribe, unsubscribe or ping"})
		}
	}
}

func (m *Market) resolveSub(s sub) (sub, string) {
	switch s.Channel {
	case "blocks":
		return s, ""
	case "trades", "orderbook", "ticker":
		s.Interval = ""
	case "candles":
		if s.Interval == "" {
			s.Interval = "1m"
		}
		if _, ok := Intervals[s.Interval]; !ok {
			return s, "interval must be one of " + strings.Join(sortedIntervals(), ", ")
		}
	default:
		return s, "channel must be trades, orderbook, ticker, candles or blocks"
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	mi := m.find(s.Market)
	if mi == nil {
		return s, "unknown market " + s.Market + " (see /api/v1/markets)"
	}
	s.key, s.Market = mi.Key, m.name(mi)
	return s, ""
}

// snapshot builds the message for one subscription; newTrades limits the
// trades channel to what is new in this block (nil = the latest 50).
func (m *Market) snapshot(ctx context.Context, s sub, newTrades []Trade) any {
	if s.Channel == "orderbook" {
		m.mu.RLock()
		mi := m.markets[s.key]
		m.mu.RUnlock()
		if mi == nil {
			return nil
		}
		v, err := m.book(ctx, mi, 50)
		if err != nil {
			return map[string]any{"type": "error", "error": "node: " + err.Error()}
		}
		return map[string]any{"type": "orderbook", "market": s.Market, "data": v}
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	mi := m.markets[s.key]
	switch s.Channel {
	case "blocks":
		return map[string]any{"type": "block", "height": m.height, "time": m.blockT}
	case "ticker":
		if mi == nil {
			return nil
		}
		return map[string]any{"type": "ticker", "market": s.Market, "data": m.ticker(mi, time.Now())}
	case "trades":
		out := []tradeView{}
		if newTrades == nil {
			ts := m.trades[s.key]
			for i := len(ts) - 1; i >= 0 && len(out) < 50; i-- {
				out = append(out, m.tradeView(ts[i]))
			}
		} else {
			for i := len(newTrades) - 1; i >= 0; i-- {
				if marketKey(newTrades[i].Base, newTrades[i].Quote) == s.key {
					out = append(out, m.tradeView(newTrades[i]))
				}
			}
			if len(out) == 0 {
				return nil
			}
		}
		return map[string]any{"type": "trades", "market": s.Market, "snapshot": newTrades == nil, "data": out}
	case "candles":
		if mi == nil {
			return nil
		}
		step := Intervals[s.Interval]
		limit := 500
		if newTrades != nil {
			limit = 2 // the current candle and the one just closed
		}
		c := m.candles(mi, step, 0, time.Now().Unix()+step, limit)
		if c == nil {
			c = []Candle{}
		}
		return map[string]any{"type": "candles", "market": s.Market, "interval": s.Interval, "snapshot": newTrades == nil, "data": c}
	}
	return nil
}

// publish sends block updates to subscribers of the touched markets.
func (m *Market) publish(ctx context.Context, b Block, trades []Trade, touched map[string]bool) {
	m.hub.mu.Lock()
	clients := make([]*client, 0, len(m.hub.clients))
	for c := range m.hub.clients {
		clients = append(clients, c)
	}
	m.hub.mu.Unlock()
	if len(clients) == 0 {
		return
	}
	if trades == nil {
		trades = []Trade{}
	}
	cache := map[string]any{}
	for _, c := range clients {
		c.mu.Lock()
		subs := make([]sub, 0, len(c.subs))
		for _, s := range c.subs {
			subs = append(subs, s)
		}
		c.mu.Unlock()
		for _, s := range subs {
			if s.Channel != "blocks" && !touched[s.key] {
				continue
			}
			msg, ok := cache[s.id()]
			if !ok {
				msg = m.snapshot(ctx, s, trades)
				cache[s.id()] = msg
			}
			if msg != nil {
				c.push(msg)
			}
		}
	}
	if n := len(trades); n > 0 {
		log.Printf("block %d: %d trades, %d clients", b.Height, n, len(clients))
	}
}
