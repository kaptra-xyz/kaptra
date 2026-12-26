// Package cli has the x/guard commands that take a public key.
package cli

import (
	"fmt"
	"os"
	"strings"

	"github.com/spf13/cobra"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/client/flags"
	"github.com/cosmos/cosmos-sdk/client/tx"
	codectypes "github.com/cosmos/cosmos-sdk/codec/types"
	cryptotypes "github.com/cosmos/cosmos-sdk/crypto/types"

	"github.com/kaptra-xyz/kaptra/x/guard/types"
)

func TxCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:                        types.ModuleName,
		Short:                      "Guard transactions: delayed transfers, guardian, new keys",
		DisableFlagParsing:         true,
		SuggestionsMinimumDistance: 2,
		RunE:                       client.ValidateCmd,
	}
	cmd.AddCommand(rotateKeyCmd(), recoverCmd())
	return cmd
}

// readKey takes a public key as JSON ({"@type":"/kaptra.crypto.mldsa44.PubKey","key":"..."},
// as printed by "kaptrad pq pubkey" or "kaptrad keys show -p") or a file with it.
func readKey(clientCtx client.Context, arg string) (*codectypes.Any, error) {
	bz := []byte(arg)
	if !strings.HasPrefix(strings.TrimSpace(arg), "{") {
		var err error
		if bz, err = os.ReadFile(arg); err != nil {
			return nil, err
		}
	}
	var pk cryptotypes.PubKey
	if err := clientCtx.Codec.UnmarshalInterfaceJSON(bz, &pk); err != nil {
		return nil, fmt.Errorf("not a public key: %w", err)
	}
	if err := types.CheckKey(pk); err != nil {
		return nil, err
	}
	return codectypes.NewAnyWithValue(pk)
}

func rotateKeyCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "rotate-key [new-public-key-json-or-file]",
		Short: "Give your account (--from) a new key and keep its address",
		Long: `Gives the account a new key; its address and balances stay. Use it to move
a classic account to a post-quantum key:

  kaptrad pq keygen mine                       # or: kaptrad pq keygen mine --scheme slh-dsa
  kaptrad tx guard rotate-key "$(kaptrad pq pubkey mine)" --from <classic key>

After that the old key can no longer sign for the account; sign with
"kaptrad pq sign ... --signer <address>". With a guard the change waits for
the transfer delay and can be cancelled.`,
		Args: cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			clientCtx, err := client.GetClientTxContext(cmd)
			if err != nil {
				return err
			}
			key, err := readKey(clientCtx, args[0])
			if err != nil {
				return err
			}
			msg := &types.MsgRotateKey{Owner: clientCtx.GetFromAddress().String(), NewPubKey: key}
			return tx.GenerateOrBroadcastTxCLI(clientCtx, cmd.Flags(), msg)
		},
	}
	flags.AddTxFlagsToCmd(cmd)
	return cmd
}

func recoverCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "recover [owner] [new-public-key-json-or-file]",
		Short: "As the guardian (--from), give a guarded account a new key after its recovery delay",
		Args:  cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			clientCtx, err := client.GetClientTxContext(cmd)
			if err != nil {
				return err
			}
			key, err := readKey(clientCtx, args[1])
			if err != nil {
				return err
			}
			msg := &types.MsgRecover{Guardian: clientCtx.GetFromAddress().String(), Owner: args[0], NewPubKey: key}
			return tx.GenerateOrBroadcastTxCLI(clientCtx, cmd.Flags(), msg)
		},
	}
	flags.AddTxFlagsToCmd(cmd)
	return cmd
}
