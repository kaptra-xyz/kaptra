package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Chain reads a Kaptra node: CometBFT RPC for blocks and events, REST for module state.
type Chain struct {
	RPC, REST string
	HTTP      *http.Client
}

func (c *Chain) get(ctx context.Context, u string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	resp, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode != http.StatusOK {
		return &httpError{Status: resp.StatusCode, Body: strings.TrimSpace(string(body))}
	}
	return json.Unmarshal(body, out)
}

type httpError struct {
	Status int
	Body   string
}

func (e *httpError) Error() string {
	b := e.Body
	if len(b) > 300 {
		b = b[:300]
	}
	return fmt.Sprintf("HTTP %d: %s", e.Status, b)
}

// rpc calls a CometBFT JSON-RPC GET endpoint and unpacks "result".
func (c *Chain) rpc(ctx context.Context, method string, params url.Values, out any) error {
	var env struct {
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
			Data    string `json:"data"`
		} `json:"error"`
	}
	u := strings.TrimRight(c.RPC, "/") + "/" + method
	if len(params) > 0 {
		u += "?" + params.Encode()
	}
	if err := c.get(ctx, u, &env); err != nil {
		return err
	}
	if env.Error != nil {
		return fmt.Errorf("%s: %s %s", method, env.Error.Message, env.Error.Data)
	}
	return json.Unmarshal(env.Result, out)
}

// RestGet reads a REST path of the node into out.
func (c *Chain) RestGet(ctx context.Context, path string, q url.Values, out any) error {
	u := strings.TrimRight(c.REST, "/") + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	return c.get(ctx, u, out)
}

// Status is the part of /status the indexer needs.
type Status struct {
	ChainID  string
	Latest   int64
	Earliest int64
}

func (c *Chain) Status(ctx context.Context) (Status, error) {
	var r struct {
		NodeInfo struct {
			Network string `json:"network"`
		} `json:"node_info"`
		SyncInfo struct {
			Latest   string `json:"latest_block_height"`
			Earliest string `json:"earliest_block_height"`
		} `json:"sync_info"`
	}
	if err := c.rpc(ctx, "status", nil, &r); err != nil {
		return Status{}, err
	}
	l, _ := strconv.ParseInt(r.SyncInfo.Latest, 10, 64)
	e, _ := strconv.ParseInt(r.SyncInfo.Earliest, 10, 64)
	return Status{ChainID: r.NodeInfo.Network, Latest: l, Earliest: e}, nil
}

// Event is an ABCI event with its attributes as a map.
type Event struct {
	Type  string
	Attrs map[string]string
	TxIdx int // -1 for block events
}

// Block is a block with the events of its successful transactions.
type Block struct {
	Height   int64
	Time     time.Time
	TxHashes []string
	Events   []Event
}

type rawEvent struct {
	Type       string `json:"type"`
	Attributes []struct {
		Key   string `json:"key"`
		Value string `json:"value"`
	} `json:"attributes"`
}

func convEvents(in []rawEvent, txIdx int) []Event {
	out := make([]Event, 0, len(in))
	for _, e := range in {
		ev := Event{Type: e.Type, Attrs: map[string]string{}, TxIdx: txIdx}
		for _, a := range e.Attributes {
			ev.Attrs[a.Key] = a.Value
		}
		out = append(out, ev)
	}
	return out
}

func (c *Chain) Block(ctx context.Context, h int64) (Block, error) {
	hs := url.Values{"height": {strconv.FormatInt(h, 10)}}
	var blk struct {
		Block struct {
			Header struct {
				Time time.Time `json:"time"`
			} `json:"header"`
			Data struct {
				Txs []string `json:"txs"`
			} `json:"data"`
		} `json:"block"`
	}
	if err := c.rpc(ctx, "block", hs, &blk); err != nil {
		return Block{}, err
	}
	var res struct {
		TxsResults []struct {
			Code   uint32     `json:"code"`
			Events []rawEvent `json:"events"`
		} `json:"txs_results"`
		FinalizeBlockEvents []rawEvent `json:"finalize_block_events"`
	}
	if err := c.rpc(ctx, "block_results", hs, &res); err != nil {
		return Block{}, err
	}
	b := Block{Height: h, Time: blk.Block.Header.Time}
	for _, tx := range blk.Block.Data.Txs {
		raw, err := base64.StdEncoding.DecodeString(tx)
		if err != nil {
			b.TxHashes = append(b.TxHashes, "")
			continue
		}
		sum := sha256.Sum256(raw)
		b.TxHashes = append(b.TxHashes, strings.ToUpper(hex.EncodeToString(sum[:])))
	}
	for i, r := range res.TxsResults {
		if r.Code != 0 {
			continue
		}
		b.Events = append(b.Events, convEvents(r.Events, i)...)
	}
	b.Events = append(b.Events, convEvents(res.FinalizeBlockEvents, -1)...)
	return b, nil
}

// FirstBlockTime is the time of the earliest block the node has, as text.
func (c *Chain) FirstBlockTime(ctx context.Context, h int64) (string, error) {
	var r struct {
		Header struct {
			Time string `json:"time"`
		} `json:"header"`
	}
	if err := c.rpc(ctx, "header", url.Values{"height": {strconv.FormatInt(h, 10)}}, &r); err != nil {
		return "", err
	}
	return r.Header.Time, nil
}
