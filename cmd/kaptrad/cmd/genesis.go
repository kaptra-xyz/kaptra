package cmd

import (
	"encoding/json"
	"fmt"

	"github.com/spf13/cobra"

	"github.com/cosmos/cosmos-sdk/client"
	"github.com/cosmos/cosmos-sdk/codec"
	"github.com/cosmos/cosmos-sdk/server"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	"github.com/cosmos/cosmos-sdk/x/genutil"
	genutiltypes "github.com/cosmos/cosmos-sdk/x/genutil/types"

	emissiontypes "github.com/kaptra-xyz/kaptra/x/emission/types"
	permissionstypes "github.com/kaptra-xyz/kaptra/x/permissions/types"
)

// editGenesis loads genesis.json, lets fn change the app state and saves it.
func editGenesis(cmd *cobra.Command, fn func(cdc codec.Codec, appState map[string]json.RawMessage) error) error {
	clientCtx := client.GetClientContextFromCmd(cmd)
	serverCtx := server.GetServerContextFromCmd(cmd)
	genFile := serverCtx.Config.GenesisFile()

	appState, appGenesis, err := genutiltypes.GenesisStateFromGenFile(genFile)
	if err != nil {
		return fmt.Errorf("failed to read genesis: %w", err)
	}
	if err := fn(clientCtx.Codec, appState); err != nil {
		return err
	}
	appStateJSON, err := json.Marshal(appState)
	if err != nil {
		return err
	}
	appGenesis.AppState = appStateJSON
	return genutil.ExportGenesisFile(appGenesis, genFile)
}

// AllowValidatorGenesisCmd adds an operator address to the validator
// allowlist in genesis.json. Only allowlisted addresses can submit a gentx.
func AllowValidatorGenesisCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "allow-validator [address] [note]",
		Short: "Add an operator account address to the validator allowlist in genesis.json",
		Args:  cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			addr := args[0]
			if _, err := sdk.AccAddressFromBech32(addr); err != nil {
				return fmt.Errorf("invalid address: %w", err)
			}
			note := ""
			if len(args) == 2 {
				note = args[1]
			}
			return editGenesis(cmd, func(cdc codec.Codec, appState map[string]json.RawMessage) error {
				var gs permissionstypes.GenesisState
				cdc.MustUnmarshalJSON(appState[permissionstypes.ModuleName], &gs)
				for _, v := range gs.AllowedValidators {
					if v.Address == addr {
						return fmt.Errorf("%s is already allowlisted", addr)
					}
				}
				gs.AllowedValidators = append(gs.AllowedValidators, permissionstypes.AllowedValidator{Address: addr, Note: note})
				appState[permissionstypes.ModuleName] = cdc.MustMarshalJSON(&gs)
				return nil
			})
		},
	}
	return cmd
}

// SetPermissionsAdminGenesisCmd sets the allowlist admin (licensing council).
func SetPermissionsAdminGenesisCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "set-permissions-admin [address]",
		Short: "Set the address (e.g. a licensing council multisig) that may manage the validator allowlist besides governance",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			if _, err := sdk.AccAddressFromBech32(args[0]); err != nil {
				return fmt.Errorf("invalid address: %w", err)
			}
			return editGenesis(cmd, func(cdc codec.Codec, appState map[string]json.RawMessage) error {
				var gs permissionstypes.GenesisState
				cdc.MustUnmarshalJSON(appState[permissionstypes.ModuleName], &gs)
				gs.Params.Admin = args[0]
				appState[permissionstypes.ModuleName] = cdc.MustMarshalJSON(&gs)
				return nil
			})
		},
	}
}

// FundReserveGenesisCmd puts coins on the emission module account (the
// staking reward reserve). The account is created with burner permission only.
func FundReserveGenesisCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "fund-reserve [amount]",
		Short: "Put coins into the staking reward reserve (emission module account) in genesis.json",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			coins, err := sdk.ParseCoinsNormalized(args[0])
			if err != nil {
				return err
			}
			return editGenesis(cmd, func(cdc codec.Codec, appState map[string]json.RawMessage) error {
				addr := authtypes.NewModuleAddress(emissiontypes.ModuleName)

				authGen := authtypes.GetGenesisStateFromAppState(cdc, appState)
				accs, err := authtypes.UnpackAccounts(authGen.Accounts)
				if err != nil {
					return err
				}
				if !accs.Contains(addr) {
					accs = append(accs, authtypes.NewEmptyModuleAccount(emissiontypes.ModuleName, authtypes.Burner))
					accs = authtypes.SanitizeGenesisAccounts(accs)
					packed, err := authtypes.PackAccounts(accs)
					if err != nil {
						return err
					}
					authGen.Accounts = packed
					bz, err := cdc.MarshalJSON(&authGen)
					if err != nil {
						return err
					}
					appState[authtypes.ModuleName] = bz
				}

				bankGen := banktypes.GetGenesisStateFromAppState(cdc, appState)
				found := false
				for i, b := range bankGen.Balances {
					if b.Address == addr.String() {
						bankGen.Balances[i].Coins = b.Coins.Add(coins...)
						found = true
					}
				}
				if !found {
					bankGen.Balances = append(bankGen.Balances, banktypes.Balance{Address: addr.String(), Coins: coins})
				}
				bankGen.Balances = banktypes.SanitizeGenesisBalances(bankGen.Balances)
				bankGen.Supply = bankGen.Supply.Add(coins...)
				bz, err := cdc.MarshalJSON(bankGen)
				if err != nil {
					return err
				}
				appState[banktypes.ModuleName] = bz
				return nil
			})
		},
	}
}
