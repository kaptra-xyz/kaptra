package main

import (
	"fmt"
	"os"

	"github.com/kaptra-xyz/kaptra/app"
	"github.com/kaptra-xyz/kaptra/cmd/kaptrad/cmd"

	svrcmd "github.com/cosmos/cosmos-sdk/server/cmd"
)

func main() {
	rootCmd := cmd.NewRootCmd()
	if err := svrcmd.Execute(rootCmd, "KAPTRA", app.DefaultNodeHome); err != nil {
		fmt.Fprintln(rootCmd.OutOrStderr(), err)
		os.Exit(1)
	}
}
