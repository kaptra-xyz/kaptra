package cmd

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/spf13/cobra"

	"cosmossdk.io/x/feegrant"

	"github.com/cosmos/cosmos-sdk/codec"
	sdk "github.com/cosmos/cosmos-sdk/types"
	authtypes "github.com/cosmos/cosmos-sdk/x/auth/types"
	"github.com/cosmos/cosmos-sdk/x/group"
)

const (
	flagThreshold    = "threshold"
	flagVotingPeriod = "voting-period"
	flagCreatedAt    = "created-at"

	// groupPolicyTablePrefix is x/group's keeper.GroupPolicyTablePrefix; the
	// group module derives policy account addresses with it.
	groupPolicyTablePrefix byte = 0x20
)

// groupPolicyCredential is the key x/group derives for the n-th group policy
// account (MsgCreateGroupPolicy does the same with its policy sequence).
func groupPolicyCredential(seq uint64) (*authtypes.ModuleCredential, error) {
	key := make([]byte, 8)
	binary.BigEndian.PutUint64(key, seq)
	return authtypes.NewModuleCredential(group.ModuleName, []byte{groupPolicyTablePrefix}, key)
}

func readGroupGenesis(cdc codec.Codec, appState map[string]json.RawMessage) (*group.GenesisState, error) {
	raw, ok := appState[group.ModuleName]
	if !ok {
		return nil, errors.New("genesis has no x/group state: this binary has no group module")
	}
	var gs group.GenesisState
	if err := cdc.UnmarshalJSON(raw, &gs); err != nil {
		return nil, err
	}
	return &gs, nil
}

func writeGroupGenesis(cdc codec.Codec, appState map[string]json.RawMessage, gs *group.GenesisState) error {
	bz, err := cdc.MarshalJSON(gs)
	if err != nil {
		return err
	}
	appState[group.ModuleName] = bz
	return nil
}

// newGroupPolicyAccount reserves the next group policy address, registers its
// unclaimable auth account (plain or vesting) with the given balance and
// returns the address.
func newGroupPolicyAccount(cdc codec.Codec, appState map[string]json.RawMessage, gs *group.GenesisState,
	groupID uint64, admin string, label string, threshold string, voting time.Duration, createdAt time.Time,
	total sdk.Coin, sched *vestingSchedule,
) (sdk.AccAddress, error) {
	authGen := authtypes.GetGenesisStateFromAppState(cdc, appState)
	accs, err := authtypes.UnpackAccounts(authGen.Accounts)
	if err != nil {
		return nil, err
	}
	// skip addresses that already exist, as the group module does
	var cred *authtypes.ModuleCredential
	for {
		gs.GroupPolicySeq++
		if cred, err = groupPolicyCredential(gs.GroupPolicySeq); err != nil {
			return nil, err
		}
		if !accs.Contains(sdk.AccAddress(cred.Address())) {
			break
		}
	}
	addr := sdk.AccAddress(cred.Address())
	if admin == "" {
		admin = addr.String() // the group's own first account administers it
	}
	adminAddr, err := sdk.AccAddressFromBech32(admin)
	if err != nil {
		return nil, err
	}
	policy := group.NewThresholdDecisionPolicy(threshold, voting, 0)
	info, err := group.NewGroupPolicyInfo(addr, groupID, adminAddr, label, 1, policy, createdAt)
	if err != nil {
		return nil, err
	}
	gs.GroupPolicies = append(gs.GroupPolicies, &info)

	base, err := authtypes.NewBaseAccountWithPubKey(cred)
	if err != nil {
		return nil, err
	}
	if err := addGenesisAccount(cdc, appState, base, total, sched); err != nil {
		return nil, err
	}
	return addr, nil
}

func findGroup(gs *group.GenesisState, id uint64) (*group.GroupInfo, error) {
	for _, g := range gs.Groups {
		if g.Id == id {
			return g, nil
		}
	}
	return nil, fmt.Errorf("group %d not found in genesis", id)
}

func groupFlags(cmd *cobra.Command) {
	cmd.Flags().String(flagThreshold, "", "votes needed to execute a proposal (default: a majority of the members)")
	cmd.Flags().Duration(flagVotingPeriod, 48*time.Hour, "how long a proposal stays open for votes")
	cmd.Flags().String(flagCreatedAt, "", "creation time recorded in the group, RFC3339 (default: genesis time)")
}

func groupCreatedAt(cmd *cobra.Command) (time.Time, error) {
	s, _ := cmd.Flags().GetString(flagCreatedAt)
	if s == "" {
		s, _ = cmd.Flags().GetString(flagStartTime)
	}
	if s == "" {
		return time.Unix(0, 0).UTC(), nil
	}
	return time.Parse(time.RFC3339, s)
}

// AddGroupGenesisCmd creates a group (a council: members with one vote each)
// and its first group account, which administers the group: changing the
// members later takes a proposal that reaches the threshold.
func AddGroupGenesisCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "add-group [name] [member1,member2,...]",
		Short: "Create a council group (one vote per member) whose first group account administers it; prints group id and that address",
		Long: `Create an x/group group in genesis.json. Every member gets weight 1. The
group's first group account (a group policy with the threshold) becomes the
admin of the group and of every account added to it later with
add-group-account, so members and rules change only by a proposal of the
group itself. Prints "<group id> <admin account address>".`,
		Args: cobra.ExactArgs(2),
		RunE: func(cmd *cobra.Command, args []string) error {
			members := strings.Split(args[1], ",")
			seen := map[string]bool{}
			for _, m := range members {
				if _, err := sdk.AccAddressFromBech32(m); err != nil {
					return fmt.Errorf("member %q: %w", m, err)
				}
				if seen[m] {
					return fmt.Errorf("member %s listed twice", m)
				}
				seen[m] = true
			}
			threshold, _ := cmd.Flags().GetString(flagThreshold)
			if threshold == "" {
				threshold = strconv.Itoa(len(members)/2 + 1)
			}
			if t, err := strconv.Atoi(threshold); err != nil || t < 1 || t > len(members) {
				return fmt.Errorf("--threshold must be between 1 and %d", len(members))
			}
			voting, _ := cmd.Flags().GetDuration(flagVotingPeriod)
			createdAt, err := groupCreatedAt(cmd)
			if err != nil {
				return err
			}
			var out string
			err = editGenesis(cmd, func(cdc codec.Codec, appState map[string]json.RawMessage) error {
				gs, err := readGroupGenesis(cdc, appState)
				if err != nil {
					return err
				}
				gs.GroupSeq++
				id := gs.GroupSeq
				addr, err := newGroupPolicyAccount(cdc, appState, gs, id, "", args[0], threshold, voting, createdAt,
					sdk.Coin{}, nil)
				if err != nil {
					return err
				}
				gs.Groups = append(gs.Groups, &group.GroupInfo{
					Id: id, Admin: addr.String(), Metadata: args[0], Version: 1,
					TotalWeight: strconv.Itoa(len(members)), CreatedAt: createdAt,
				})
				for _, m := range members {
					gs.GroupMembers = append(gs.GroupMembers, &group.GroupMember{
						GroupId: id, Member: &group.Member{Address: m, Weight: "1", AddedAt: createdAt},
					})
				}
				out = fmt.Sprintf("%d %s", id, addr)
				return writeGroupGenesis(cdc, appState, gs)
			})
			if err != nil {
				return err
			}
			fmt.Fprintln(cmd.OutOrStdout(), out)
			return nil
		},
	}
	groupFlags(cmd)
	cmd.Flags().String(flagStartTime, "", "")
	_ = cmd.Flags().MarkHidden(flagStartTime)
	return cmd
}

// AddGroupAccountGenesisCmd adds a funded group account to an existing group.
func AddGroupAccountGenesisCmd() *cobra.Command {
	cmd := &cobra.Command{
		Use:   "add-group-account [group-id] [label] [amount]",
		Short: "Add a funded group account (optionally with periodic vesting) to a group created by add-group; prints its address",
		Long: `Add a group policy account to a group in genesis.json and fund it. The
account is administered by the group's admin account; any payment from it
needs a proposal of the group that reaches the threshold. With --start-time
the balance vests like add-periodic-vesting-account.`,
		Args: cobra.ExactArgs(3),
		RunE: func(cmd *cobra.Command, args []string) error {
			id, err := strconv.ParseUint(args[0], 10, 64)
			if err != nil {
				return fmt.Errorf("group id: %w", err)
			}
			total, err := sdk.ParseCoinNormalized(args[2])
			if err != nil {
				return err
			}
			sched, err := vestingFromFlags(cmd, total)
			if err != nil {
				return err
			}
			voting, _ := cmd.Flags().GetDuration(flagVotingPeriod)
			createdAt, err := groupCreatedAt(cmd)
			if err != nil {
				return err
			}
			var out string
			err = editGenesis(cmd, func(cdc codec.Codec, appState map[string]json.RawMessage) error {
				gs, err := readGroupGenesis(cdc, appState)
				if err != nil {
					return err
				}
				g, err := findGroup(gs, id)
				if err != nil {
					return err
				}
				threshold, _ := cmd.Flags().GetString(flagThreshold)
				if threshold == "" {
					// same threshold as the group's admin account
					for _, p := range gs.GroupPolicies {
						if p.Address == g.Admin {
							dp, err := p.GetDecisionPolicy()
							if err != nil {
								return err
							}
							if t, ok := dp.(*group.ThresholdDecisionPolicy); ok {
								threshold = t.Threshold
							}
						}
					}
				}
				if threshold == "" {
					return errors.New("set --threshold")
				}
				addr, err := newGroupPolicyAccount(cdc, appState, gs, id, g.Admin, args[1], threshold, voting, createdAt, total, sched)
				if err != nil {
					return err
				}
				out = addr.String()
				return writeGroupGenesis(cdc, appState, gs)
			})
			if err != nil {
				return err
			}
			fmt.Fprintln(cmd.OutOrStdout(), out)
			return nil
		},
	}
	groupFlags(cmd)
	addVestingFlags(cmd)
	return cmd
}

// GrantFeesGenesisCmd lets grantees pay transaction fees from the granter's
// account up to a limit (x/feegrant), and creates the grantee accounts with
// an empty balance so they can sign from the first block. Used for council
// members, who need fees to propose and vote.
func GrantFeesGenesisCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "grant-fees [granter] [grantee1,grantee2,...] [limit-per-grantee]",
		Short: "Let accounts pay their transaction fees from the granter up to a limit (fee grant in genesis.json)",
		Args:  cobra.ExactArgs(3),
		RunE: func(cmd *cobra.Command, args []string) error {
			granter, err := sdk.AccAddressFromBech32(args[0])
			if err != nil {
				return fmt.Errorf("granter: %w", err)
			}
			limit, err := sdk.ParseCoinsNormalized(args[2])
			if err != nil {
				return err
			}
			grantees := strings.Split(args[1], ",")
			return editGenesis(cmd, func(cdc codec.Codec, appState map[string]json.RawMessage) error {
				var fg feegrant.GenesisState
				if err := cdc.UnmarshalJSON(appState[feegrant.ModuleName], &fg); err != nil {
					return err
				}
				authGen := authtypes.GetGenesisStateFromAppState(cdc, appState)
				accs, err := authtypes.UnpackAccounts(authGen.Accounts)
				if err != nil {
					return err
				}
				for _, g := range grantees {
					grantee, err := sdk.AccAddressFromBech32(g)
					if err != nil {
						return fmt.Errorf("grantee %q: %w", g, err)
					}
					grant, err := feegrant.NewGrant(granter, grantee, &feegrant.BasicAllowance{SpendLimit: limit})
					if err != nil {
						return err
					}
					fg.Allowances = append(fg.Allowances, grant)
					if !accs.Contains(grantee) {
						accs = append(accs, authtypes.NewBaseAccount(grantee, nil, 0, 0))
					}
				}
				accs = authtypes.SanitizeGenesisAccounts(accs)
				if authGen.Accounts, err = authtypes.PackAccounts(accs); err != nil {
					return err
				}
				if appState[authtypes.ModuleName], err = cdc.MarshalJSON(&authGen); err != nil {
					return err
				}
				bz, err := cdc.MarshalJSON(&fg)
				if err != nil {
					return err
				}
				appState[feegrant.ModuleName] = bz
				return nil
			})
		},
	}
}
