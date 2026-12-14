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

const matrixNumber = `([+-]?[0-9]{1,3}(?:\.[0-9]+)?)`
const matrixCoordinate = matrixNumber + "," + matrixNumber
const namedMatrixCoordinate = "lat:" + matrixNumber + ",lon:" + matrixNumber

var matrixCoordinatePatterns = map[string]*regexp.Regexp{
	"T-03A": regexp.MustCompile("^refId:" + matrixCoordinate + ",refId:" + matrixCoordinate + "$"),
	"T-03B": regexp.MustCompile("^refId:" + matrixCoordinate + "$"),
	"T-04A": regexp.MustCompile("^" + matrixCoordinate + ";" + matrixCoordinate + "$"),
	"T-04B": regexp.MustCompile("^" + matrixCoordinate + "," + matrixCoordinate + "$"),
	"T-04C": regexp.MustCompile("^" + matrixCoordinate + "[|]" + matrixCoordinate + "$"),
	"T-04D": regexp.MustCompile("^" + namedMatrixCoordinate + ";" + namedMatrixCoordinate + "$"),
}

func validateMatrixRequest(input waypointRequest) error {
	invalid := errors.New("invalid matrix WAYPOINTS")
	if input.Format != "" || len(input.Waypoints) > 4096 {
		return invalid
	}
	if input.TestCase == "T-06D" {
		if input.Waypoints != "" || input.TripPlan != nil || input.Latitude == nil || input.Longitude == nil ||
			input.Order == nil || *input.Order != 0 || !validGPSCoordinates(*input.Latitude, *input.Longitude) {
			return errors.New("invalid GPS matrix action")
		}
		return nil
	}
	if input.Latitude != nil || input.Longitude != nil || input.Order != nil {
		return invalid
	}
	if pattern := matrixCoordinatePatterns[input.TestCase]; pattern != nil {
		parts := pattern.FindStringSubmatch(input.Waypoints)
		if parts == nil || input.TripPlan != nil {
			return invalid
		}
		_, err := validateDirectWaypoints(strings.Join(parts[1:], ","), "RAW_COORDINATES")
		return err
	}
	count := map[string]int{"T-01": 1, "T-02A": 2, "T-02B": 2, "T-02C": 3, "T-02D": 3}[input.TestCase]
	options := input.TestCase == "T-02B" || input.TestCase == "T-02D"
	ids := strings.Split(input.Waypoints, ",")
	if len(ids) != count || options != (input.TripPlan != nil) {
		return invalid
	}
	if options && (input.TripPlan.StartSOE != 80 || input.TripPlan.ArrivalSOE != 50) {
		return invalid
	}
	for _, id := range ids {
		if !placeID.MatchString(id) {
			return invalid
		}
	}
	return nil
}

func validGPSCoordinates(lat, lon float64) bool {
	return math.Abs(lat) <= 90 && math.Abs(lon) <= 180
}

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
