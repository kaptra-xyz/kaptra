package types

import (
	"fmt"
	"regexp"
	"strings"
)

const (
	MinSubdenomLength = 3
	MaxSubdenomLength = 44
	MaxNameLength     = 64
	MaxDescLength     = 512
	MaxURILength      = 256
	MaxDecimals       = 18
)

var (
	subdenomRe = regexp.MustCompile(`^[a-zA-Z0-9.]+$`)
	symbolRe   = regexp.MustCompile(`^[A-Z][A-Z0-9]{1,11}$`)
)

// GetDenom builds factory/{creator}/{subdenom}.
func GetDenom(creator, subdenom string) (string, error) {
	if l := len(subdenom); l < MinSubdenomLength || l > MaxSubdenomLength || !subdenomRe.MatchString(subdenom) {
		return "", fmt.Errorf("%w: subdenom must be %d-%d letters, digits or dots", ErrInvalidDenom, MinSubdenomLength, MaxSubdenomLength)
	}
	return strings.Join([]string{DenomPrefix, creator, subdenom}, "/"), nil
}

// ParseDenom splits a factory denom into creator and subdenom.
func ParseDenom(denom string) (creator, subdenom string, err error) {
	parts := strings.Split(denom, "/")
	if len(parts) != 3 || parts[0] != DenomPrefix || parts[1] == "" {
		return "", "", fmt.Errorf("%w: %q is not a factory denom", ErrInvalidDenom, denom)
	}
	if _, err := GetDenom(parts[1], parts[2]); err != nil {
		return "", "", err
	}
	return parts[1], parts[2], nil
}

// IsFactoryDenom reports whether denom has the factory prefix.
func IsFactoryDenom(denom string) bool { return strings.HasPrefix(denom, DenomPrefix+"/") }

// ValidateSymbol checks the format of a ticker.
func ValidateSymbol(symbol string) error {
	if !symbolRe.MatchString(symbol) {
		return fmt.Errorf("%w: symbol must be 2-12 upper-case letters or digits starting with a letter", ErrInvalidMetadata)
	}
	return nil
}

// ValidateMetadataFields checks the free-form metadata fields.
func ValidateMetadataFields(name, symbol, description, uri string) error {
	if name == "" || len(name) > MaxNameLength {
		return fmt.Errorf("%w: name must be 1-%d bytes", ErrInvalidMetadata, MaxNameLength)
	}
	if err := ValidateSymbol(symbol); err != nil {
		return err
	}
	if len(description) > MaxDescLength {
		return fmt.Errorf("%w: description is longer than %d bytes", ErrInvalidMetadata, MaxDescLength)
	}
	if len(uri) > MaxURILength {
		return fmt.Errorf("%w: uri is longer than %d bytes", ErrInvalidMetadata, MaxURILength)
	}
	if uri != "" && !strings.HasPrefix(uri, "https://") && !strings.HasPrefix(uri, "ipfs://") {
		return fmt.Errorf("%w: uri must start with https:// or ipfs://", ErrInvalidMetadata)
	}
	for _, s := range []string{name, description} {
		for _, r := range s {
			if r < 0x20 && r != '\n' {
				return fmt.Errorf("%w: control characters are not allowed", ErrInvalidMetadata)
			}
		}
	}
	return nil
}
