package main

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
)

// Trade is one fill on the order book or one swap through a pool, in base
// units of the chain. Price is quote base units per base unit.
type Trade struct {
	ID     int64  `json:"id"`
	Height int64  `json:"h"`
	TimeMs int64  `json:"t"`
	Base   string `json:"b"`
	Quote  string `json:"q"`
	Price  string `json:"p"`   // decimal
	Qty    string `json:"n"`   // base units
	Value  string `json:"v"`   // quote units
	Side   string `json:"s"`   // taker side: buy | sell
	Source string `json:"src"` // book | amm
	Taker  string `json:"tk,omitempty"`
	Maker  string `json:"mk,omitempty"`
	TxHash string `json:"tx,omitempty"`
}

type storeState struct {
	ChainID string `json:"chain_id"`
	// Genesis is the time of the first block, so a reset chain with the same
	// chain id is noticed too.
	Genesis string `json:"genesis,omitempty"`
	Height  int64  `json:"height"`
	NextID  int64  `json:"next_id"`
}

// Store keeps the trade history in an append-only JSON lines file and the
// last indexed height next to it.
type Store struct {
	mu    sync.Mutex
	dir   string
	state storeState
	f     *os.File
}

func OpenStore(dir string) (*Store, error) {
	s := &Store{dir: dir, state: storeState{NextID: 1}}
	if bz, err := os.ReadFile(filepath.Join(dir, "state.json")); err == nil {
		_ = json.Unmarshal(bz, &s.state)
	}
	f, err := os.OpenFile(filepath.Join(dir, "trades.jsonl"), os.O_CREATE|os.O_APPEND|os.O_RDWR, 0o644)
	if err != nil {
		return nil, err
	}
	s.f = f
	return s, nil
}

// Load returns every stored trade up to the saved height.
func (s *Store) Load() ([]Trade, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.f.Seek(0, 0); err != nil {
		return nil, err
	}
	var out []Trade
	dropped := false
	sc := bufio.NewScanner(s.f)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		var t Trade
		if json.Unmarshal(sc.Bytes(), &t) == nil && t.Height <= s.state.Height {
			out = append(out, t)
		} else {
			dropped = true
		}
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	if dropped { // a block written after the last saved height: rewrite without it
		if err := s.f.Truncate(0); err != nil {
			return nil, err
		}
		w := bufio.NewWriter(s.f)
		for _, t := range out {
			bz, _ := json.Marshal(t)
			_, _ = w.Write(append(bz, '\n'))
		}
		if err := w.Flush(); err != nil {
			return nil, err
		}
	}
	if n := len(out); n > 0 && out[n-1].ID >= s.state.NextID {
		s.state.NextID = out[n-1].ID + 1
	}
	return out, nil
}

// Reset forgets everything (a new chain).
func (s *Store) Reset(chainID, genesis string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.f.Truncate(0); err != nil {
		return err
	}
	s.state = storeState{ChainID: chainID, Genesis: genesis, NextID: 1}
	return s.saveState()
}

func (s *Store) State() storeState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state
}

// Commit appends the trades of a block and moves the height forward. Trades
// get their ids here.
func (s *Store) Commit(height int64, trades []Trade) ([]Trade, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	w := bufio.NewWriter(s.f)
	for i := range trades {
		trades[i].ID = s.state.NextID
		s.state.NextID++
		bz, _ := json.Marshal(trades[i])
		_, _ = w.Write(append(bz, '\n'))
	}
	if err := w.Flush(); err != nil {
		return nil, err
	}
	s.state.Height = height
	return trades, s.saveState()
}

func (s *Store) saveState() error {
	bz, _ := json.Marshal(s.state)
	tmp := filepath.Join(s.dir, "state.json.tmp")
	if err := os.WriteFile(tmp, bz, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, filepath.Join(s.dir, "state.json"))
}
