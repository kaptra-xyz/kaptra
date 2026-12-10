package cmd

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/spf13/cobra"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/client/flags"
	clienttx "github.com/cosmos/cosmos-sdk/client/tx"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/tx/signing"
	authsigning "github.com/cosmos/cosmos-sdk/x/auth/signing"

	"github.com/kaptra-xyz/kaptra/crypto/mldsa44"
)

type pqKeyFile struct {
	Name    string `json:"name"`
	Address string `json:"address"`
	Seed    string `json:"seed"`
}

func pqDir(cmd *cobra.Command) string {
	home := client.GetClientContextFromCmd(cmd).HomeDir
	return filepath.Join(home, "pq-keys")
}

func loadPQKey(cmd *cobra.Command, name string) (*mldsa44.PrivKey, error) {
	bz, err := os.ReadFile(filepath.Join(pqDir(cmd), name+".json"))
	if err != nil {
		return nil, err
	}
	var f pqKeyFile
	if err := json.Unmarshal(bz, &f); err != nil {
		return nil, err
	}
	seed, err := hex.DecodeString(f.Seed)
	if err != nil || len(seed) != mldsa44.SeedSize {
		return nil, fmt.Errorf("bad key file %s", name)
	}
	return &mldsa44.PrivKey{Key: seed}, nil
}

// PQCmd groups the post-quantum key commands.
func PQCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "pq",
		Short: "Post-quantum (ML-DSA-44) accounts: create keys and sign transactions",
		Long: `Accounts with an ML-DSA-44 key sign transactions with a post-quantum
signature (FIPS 204). Keys are stored unencrypted in <home>/pq-keys; this is
for test networks only.

Flow: create a key, fund its address, build any transaction with
--generate-only --from <pq address>, sign it with "pq sign", then
broadcast it with "tx broadcast".`,
		RunE: client.ValidateCmd,
	}
	cmd.AddCommand(pqKeygenCmd(), pqShowCmd(), pqSignCmd())
	return cmd
}

func pqKeygenCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "keygen [name]",
		Short: "Create a new ML-DSA-44 key and print its address",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			dir := pqDir(cmd)
			path := filepath.Join(dir, args[0]+".json")
			if _, err := os.Stat(path); err == nil {
				return fmt.Errorf("key %q already exists", args[0])
			}
			if err := os.MkdirAll(dir, 0o700); err != nil {
				return err
			}
			priv := mldsa44.GenPrivKey()
			addr := sdk.AccAddress(priv.PubKey().Address()).String()
			bz, _ := json.MarshalIndent(pqKeyFile{Name: args[0], Address: addr, Seed: hex.EncodeToString(priv.Key)}, "", "  ")
			if err := os.WriteFile(path, bz, 0o600); err != nil {
				return err
			}
			cmd.Println(addr)
			return nil
		},
	}
	return cmd
}

func pqShowCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "show [name]",
		Short: "Print the address of an ML-DSA-44 key",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			priv, err := loadPQKey(cmd, args[0])
			if err != nil {
				return err
			}
			cmd.Println(sdk.AccAddress(priv.PubKey().Address()).String())
			return nil
		},
	}
}

func pqSignCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "sign [unsigned-tx.json] [key name]",
		Short: "Sign a transaction with an ML-DSA-44 key (SIGN_MODE_DIRECT) and print it",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			clientCtx, err := client.GetClientTxContext(cmd)
			if err != nil {
				return err
			}
			priv, err := loadPQKey(cmd, args[1])
			if err != nil {
				return err
			}
			bz, err := os.ReadFile(args[0])
			if err != nil {
				return err
			}
			stdTx, err := clientCtx.TxConfig.TxJSONDecoder()(bz)
			if err != nil {
				return err
			}
			txBuilder, err := clientCtx.TxConfig.WrapTxBuilder(stdTx)
			if err != nil {
				return err
			}
			addr := sdk.AccAddress(priv.PubKey().Address())
			accNum, seq, err := clientCtx.AccountRetriever.GetAccountNumberSequence(clientCtx, addr)
			if err != nil {
				return fmt.Errorf("account %s not found on chain (fund it first): %w", addr, err)
			}
			mode := signing.SignMode_SIGN_MODE_DIRECT
			// first pass: put the public key in, so that it is part of the signed bytes
			placeholder := signing.SignatureV2{PubKey: priv.PubKey(), Data: &signing.SingleSignatureData{SignMode: mode}, Sequence: seq}
			if err := txBuilder.SetSignatures(placeholder); err != nil {
				return err
			}
			signerData := authsigning.SignerData{
				Address: addr.String(), ChainID: clientCtx.ChainID, AccountNumber: accNum,
				Sequence: seq, PubKey: priv.PubKey(),
			}
			sig, err := clienttx.SignWithPrivKey(cmd.Context(), mode, signerData, txBuilder, priv, clientCtx.TxConfig, seq)
			if err != nil {
				return err
			}
			if err := txBuilder.SetSignatures(sig); err != nil {
				return err
			}
			out, err := clientCtx.TxConfig.TxJSONEncoder()(txBuilder.GetTx())
			if err != nil {
				return err
			}
			cmd.Println(string(out))
			return nil
		},
	}
	flags.AddTxFlagsToCmd(cmd)
	return cmd
}
