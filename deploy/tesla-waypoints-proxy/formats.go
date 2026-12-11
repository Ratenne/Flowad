package main

import (
	"errors"
	"math"
	"regexp"
	"strconv"
	"strings"
	"unicode"
)

var decimal = regexp.MustCompile(`^[+-]?(?:[0-9]{1,3}(?:\.[0-9]+)?|\.[0-9]+)$`)
var separator = regexp.MustCompile(` *[,;|:] *`)

func validateCoordinateRefIDs(wire string) error {
	tokens := strings.SplitN(wire, ",", 5)
	if len(tokens) != 4 || !strings.HasPrefix(tokens[0], "refId:") || !strings.HasPrefix(tokens[2], "refId:") {
		return errors.New("expected two coordinate refIds")
	}
	tokens[0] = strings.TrimPrefix(tokens[0], "refId:")
	tokens[2] = strings.TrimPrefix(tokens[2], "refId:")
	for _, token := range tokens {
		if !decimal.MatchString(token) {
			return errors.New("invalid coordinate refId")
		}
	}
	_, err := validateDirectWaypoints(strings.Join(tokens, ","), "RAW_COORDINATES")
	return err
}

func validateDirectWaypoints(wire, format string) (string, error) {
	invalid := errors.New("invalid experimental WAYPOINTS")
	if len(wire) > 4096 || strings.TrimSpace(wire) == "" || strings.ContainsFunc(wire, func(r rune) bool {
		return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
	}) {
		return "", invalid
	}
	if format == "RAW_COORDINATES" {
		tokens := separator.Split(wire, -1)
		if len(tokens) < 2 || len(tokens) > 32 || len(tokens)%2 != 0 {
			return "", invalid
		}
		for index, token := range tokens {
			if len(token) > 24 || !decimal.MatchString(token) {
				return "", invalid
			}
			number, err := strconv.ParseFloat(token, 64)
			limit := 90.0
			if index%2 == 1 {
				limit = 180
			}
			if err != nil || math.Abs(number) > limit {
				return "", invalid
			}
		}
	}
	return wire, nil
}
