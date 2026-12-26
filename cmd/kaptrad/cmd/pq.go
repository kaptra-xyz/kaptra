package cmd

import (
	"bufio"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"

	"github.com/spf13/cobra"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/client/flags"
	clienttx "github.com/cosmos/cosmos-sdk/client/tx"
	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/tx/signing"
	authsigning "github.com/cosmos/cosmos-sdk/x/auth/signing"

	"github.com/kaptra-xyz/kaptra/crypto/mldsa44"
	"github.com/kaptra-xyz/kaptra/crypto/slhdsa"
)

type pqKeyFile struct {
	Name    string `json:"name"`
	Address string `json:"address"`
	Seed    string `json:"seed"`
	// "mldsa44" (default, also for older files) or "slhdsa128s"
	Scheme string `json:"scheme,omitempty"`
}

func pqDir(cmd *cobra.Command) string {
	home := client.GetClientContextFromCmd(cmd).HomeDir
	return filepath.Join(home, "pq-keys")
}

func loadPQKey(cmd *cobra.Command, name string) (cryptotypes.PrivKey, error) {
	bz, err := os.ReadFile(filepath.Join(pqDir(cmd), name+".json"))
	if err != nil {
		return nil, err
	}
	var f pqKeyFile
	if err := json.Unmarshal(bz, &f); err != nil {
		return nil, err
	}
	seed, err := hex.DecodeString(f.Seed)
	if err != nil {
		return nil, fmt.Errorf("bad key file %s", name)
	}
	switch f.Scheme {
	case "", mldsa44.KeyType:
		if len(seed) == mldsa44.SeedSize {
			return &mldsa44.PrivKey{Key: seed}, nil
		}
	case slhdsa.KeyType:
		if len(seed) == slhdsa.SeedSize {
			return &slhdsa.PrivKey{Key: seed}, nil
		}
	}
	return nil, fmt.Errorf("bad key file %s", name)
}

// PQCmd groups the post-quantum key commands.
func PQCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "pq",
		Short: "Post-quantum (ML-DSA-44, SLH-DSA) accounts: create keys and sign transactions",
		Long: `Accounts with an ML-DSA-44 key sign transactions with a post-quantum
signature (FIPS 204). Keys are stored unencrypted in <home>/pq-keys; this is
for test networks only.

Flow: create a key, fund its address, build any transaction with
--generate-only --from <pq address>, sign it with "pq sign", then
broadcast it with "tx broadcast".`,
		RunE: client.ValidateCmd,
	}
	cmd.AddCommand(pqKeygenCmd(), pqRecoverCmd(), pqShowCmd(), pqPubkeyCmd(), pqSignCmd())
	return cmd
}

func savePQKey(cmd *cobra.Command, name string, priv cryptotypes.PrivKey) (string, error) {
	dir := pqDir(cmd)
	path := filepath.Join(dir, name+".json")
	if _, err := os.Stat(path); err == nil {
		return "", fmt.Errorf("key %q already exists", name)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	addr := sdk.AccAddress(priv.PubKey().Address()).String()
	bz, _ := json.MarshalIndent(pqKeyFile{Name: name, Address: addr, Seed: hex.EncodeToString(priv.Bytes()), Scheme: priv.Type()}, "", "  ")
	return addr, os.WriteFile(path, bz, 0o600)
}

func pqRecoverCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "recover [name]",
		Short: "Store the post-quantum key of the Kaptra wallet's 12 recovery words",
		Long: `Reads the recovery words of the Kaptra wallet (app.kaptra.xyz, Telegram)
from standard input and stores the same post-quantum key the wallet uses, so
that the post-quantum address in the wallet can also sign here.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			cmd.PrintErrln("Enter the recovery words:")
			line, err := bufio.NewReader(cmd.InOrStdin()).ReadString('\n')
			if err != nil && line == "" {
				return err
			}
			priv, err := mldsa44.PrivKeyFromMnemonic(line)
			if err != nil {
				return err
			}
			addr, err := savePQKey(cmd, args[0], priv)
			if err != nil {
				return err
			}
			cmd.Println(addr)
			return nil
		},
	}
}

func pqKeygenCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "keygen [name]",
		Short: "Create a new post-quantum key (ML-DSA-44, or SLH-DSA with --scheme slh-dsa) and print its address",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			var priv cryptotypes.PrivKey
			switch scheme, _ := cmd.Flags().GetString("scheme"); scheme {
			case "ml-dsa", "mldsa44":
				priv = mldsa44.GenPrivKey()
			case "slh-dsa", "slhdsa128s":
				priv = slhdsa.GenPrivKey()
			default:
				return fmt.Errorf("unknown scheme %q: ml-dsa or slh-dsa", scheme)
			}
			addr, err := savePQKey(cmd, args[0], priv)
			if err != nil {
				return err
			}
			cmd.Println(addr)
			return nil
		},
	}
	cmd.Flags().String("scheme", "ml-dsa", "ml-dsa (ML-DSA-44, FIPS 204) or slh-dsa (SLH-DSA-SHA2-128s, FIPS 205, hash-based; 7.8 KB signatures)")
	return cmd
}

func pqPubkeyCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "pubkey [name]",
		Short: "Print the public key as JSON (for kaptrad tx guard rotate-key)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			priv, err := loadPQKey(cmd, args[0])
			if err != nil {
				return err
			}
			bz, err := client.GetClientContextFromCmd(cmd).Codec.MarshalInterfaceJSON(priv.PubKey())
			if err != nil {
				return err
			}
			cmd.Println(string(bz))
			return nil
		},
	}
}

func pqShowCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "show [name]",
		Short: "Print the address of a post-quantum key",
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
		Short: "Sign a transaction with a post-quantum key (SIGN_MODE_DIRECT) and print it",
		Long: `Signs with a key from <home>/pq-keys. For an account that was given this key
with "kaptrad tx guard rotate-key", pass the account's address with --signer.`,
		Args: cobra.ExactArgs(2),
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
			if s, _ := cmd.Flags().GetString("signer"); s != "" {
				if addr, err = sdk.AccAddressFromBech32(s); err != nil {
					return err
				}
			}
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
	cmd.Flags().String("signer", "", "address of the account, when it is not the key's own address (rotated key)")
	return cmd
}
