package cmd

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/spf13/cobra"

	"cosmossdk.io/math"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	vestingtypes "github.com/cosmos/cosmos-sdk/x/auth/vesting/types"
	banktypes "github.com/cosmos/cosmos-sdk/x/bank/types"
	distrtypes "github.com/cosmos/cosmos-sdk/x/distribution/types"
)

const (
	flagStartTime     = "start-time"
	flagUnlocked      = "unlocked"
	flagCliffMonths   = "cliff-months"
	flagVestingMonths = "vesting-months"
)

// MonthlyPeriods splits locked into vestingMonths equal monthly portions.
// Nothing vests during the first cliffMonths months; the first portion vests
// at the end of month cliffMonths+1 and the last at month
// cliffMonths+vestingMonths. Month boundaries are calendar months (UTC)
// counted from start; the last portion takes the rounding remainder.
func MonthlyPeriods(start time.Time, locked sdk.Coin, cliffMonths, vestingMonths int) (vestingtypes.Periods, error) {
	if vestingMonths < 1 {
		return nil, errors.New("vesting-months must be at least 1")
	}
	if cliffMonths < 0 {
		return nil, errors.New("cliff-months must not be negative")
	}
	if !locked.Amount.IsPositive() {
		return nil, errors.New("nothing to vest")
	}
	start = start.UTC()
	portion := locked.Amount.QuoRaw(int64(vestingMonths))
	periods := make(vestingtypes.Periods, 0, vestingMonths)
	prev := start
	given := math.ZeroInt()
	for m := 1; m <= vestingMonths; m++ {
		at := start.AddDate(0, cliffMonths+m, 0)
		amt := portion
		if m == vestingMonths {
			amt = locked.Amount.Sub(given)
		}
		given = given.Add(amt)
		periods = append(periods, vestingtypes.Period{
			Length: at.Unix() - prev.Unix(),
			Amount: sdk.NewCoins(sdk.NewCoin(locked.Denom, amt)),
		})
		prev = at
	}
	return periods, nil
}

// AddPeriodicVestingAccountGenesisCmd adds an account whose balance unlocks
// on a schedule: an optional part at the start, then equal monthly portions
// after an optional cliff. Locked tokens can be staked but not transferred.
func AddPeriodicVestingAccountGenesisCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "add-periodic-vesting-account [address] [amount]",
		Short: "Add a genesis account whose balance unlocks monthly after an optional cliff",
		Long: `Add a genesis account with a periodic vesting schedule.

--unlocked of the amount is transferable from --start-time. The rest vests in
--vesting-months equal calendar-month portions; the first portion vests at the
end of month --cliff-months + 1. Example: 12-month cliff, then 36 months:
  --cliff-months 12 --vesting-months 36  (first portion at month 13, last at 48)
A plain 24-month lock: --cliff-months 23 --vesting-months 1.`,
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			addr, err := sdk.AccAddressFromBech32(args[0])
			if err != nil {
				return fmt.Errorf("invalid address: %w", err)
			}
			total, err := sdk.ParseCoinNormalized(args[1])
			if err != nil {
				return err
			}
			sched, err := vestingFromFlags(cmd, total)
			if err != nil {
				return err
			}
			if sched == nil {
				return errors.New("no vesting schedule: use 'genesis add-genesis-account' for a plain account")
			}
			return editGenesis(cmd, func(cdc codec.Codec, appState map[string]json.RawMessage) error {
				return addGenesisAccount(cdc, appState, authtypes.NewBaseAccount(addr, nil, 0, 0), total, sched)
			})
		},
	}
	addVestingFlags(cmd)
	_ = cmd.MarkFlagRequired(flagStartTime)
	return cmd
}

// vestingSchedule is a parsed periodic vesting schedule.
type vestingSchedule struct {
	locked  sdk.Coin
	start   int64
	periods vestingtypes.Periods
}

func addVestingFlags(cmd *cobra.Command) {
	cmd.Flags().String(flagStartTime, "", "vesting start, RFC3339 (usually the mainnet genesis time)")
	cmd.Flags().String(flagUnlocked, "", "part of the amount that is transferable from the start, e.g. 10000000000000ukptr")
	cmd.Flags().Int(flagCliffMonths, 0, "months before the first monthly portion")
	cmd.Flags().Int(flagVestingMonths, 1, "number of equal monthly portions")
}

// vestingFromFlags reads the vesting flags. It returns nil when --start-time
// is not set (a plain account).
func vestingFromFlags(cmd *cobra.Command, total sdk.Coin) (*vestingSchedule, error) {
	startStr, _ := cmd.Flags().GetString(flagStartTime)
	if startStr == "" {
		return nil, nil
	}
	start, err := time.Parse(time.RFC3339, startStr)
	if err != nil {
		return nil, fmt.Errorf("--%s must be an RFC3339 time such as 2027-11-01T00:00:00Z: %w", flagStartTime, err)
	}
	unlocked := sdk.NewCoin(total.Denom, math.ZeroInt())
	if s, _ := cmd.Flags().GetString(flagUnlocked); s != "" {
		if unlocked, err = sdk.ParseCoinNormalized(s); err != nil {
			return nil, err
		}
		if unlocked.Denom != total.Denom {
			return nil, errors.New("--unlocked must use the same denom as the amount")
		}
	}
	if unlocked.Amount.GTE(total.Amount) {
		return nil, errors.New("--unlocked must be smaller than the amount")
	}
	cliff, _ := cmd.Flags().GetInt(flagCliffMonths)
	months, _ := cmd.Flags().GetInt(flagVestingMonths)
	locked := total.Sub(unlocked)
	periods, err := MonthlyPeriods(start, locked, cliff, months)
	if err != nil {
		return nil, err
	}
	return &vestingSchedule{locked: locked, start: start.Unix(), periods: periods}, nil
}

// addGenesisAccount adds base (wrapped in a periodic vesting account when
// sched is set) to the auth genesis and total to its balance.
func addGenesisAccount(cdc codec.Codec, appState map[string]json.RawMessage, base *authtypes.BaseAccount, total sdk.Coin, sched *vestingSchedule) error {
	authGen := authtypes.GetGenesisStateFromAppState(cdc, appState)
	accs, err := authtypes.UnpackAccounts(authGen.Accounts)
	if err != nil {
		return err
	}
	addr := base.GetAddress()
	if accs.Contains(addr) {
		return fmt.Errorf("account %s already exists in genesis", addr)
	}
	var acc authtypes.GenesisAccount = base
	if sched != nil {
		pva, err := vestingtypes.NewPeriodicVestingAccount(base, sdk.NewCoins(sched.locked), sched.start, sched.periods)
		if err != nil {
			return err
		}
		acc = pva
	}
	if err := acc.Validate(); err != nil {
		return err
	}
	accs = authtypes.SanitizeGenesisAccounts(append(accs, acc))
	if authGen.Accounts, err = authtypes.PackAccounts(accs); err != nil {
		return err
	}
	if appState[authtypes.ModuleName], err = cdc.MarshalJSON(&authGen); err != nil {
		return err
	}
	if total.Amount.IsNil() || total.IsZero() {
		return nil
	}
	return addGenesisBalance(cdc, appState, addr, sdk.NewCoins(total))
}

// FundCommunityPoolGenesisCmd puts coins into the on-chain community pool
// (x/distribution). The pool is spent only by a governance proposal.
func FundCommunityPoolGenesisCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "fund-community-pool [amount]",
		Short: "Put coins into the community pool in genesis.json (spendable only by governance)",
		Args:  cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			coins, err := sdk.ParseCoinsNormalized(args[0])
			if err != nil {
				return err
			}
			return editGenesis(cmd, func(cdc codec.Codec, appState map[string]json.RawMessage) error {
				var distrGen distrtypes.GenesisState
				cdc.MustUnmarshalJSON(appState[distrtypes.ModuleName], &distrGen)
				distrGen.FeePool.CommunityPool = distrGen.FeePool.CommunityPool.Add(sdk.NewDecCoinsFromCoins(coins...)...)
				if appState[distrtypes.ModuleName], err = cdc.MarshalJSON(&distrGen); err != nil {
					return err
				}
				return addGenesisBalance(cdc, appState, authtypes.NewModuleAddress(distrtypes.ModuleName), coins)
			})
		},
	}
}

// addGenesisBalance adds coins to an address in the bank genesis and to the supply.
func addGenesisBalance(cdc codec.Codec, appState map[string]json.RawMessage, addr sdk.AccAddress, coins sdk.Coins) error {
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
}
