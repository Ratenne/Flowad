module flowad/tesla-waypoints-proxy

go 1.23

require (
	github.com/teslamotors/vehicle-command v0.4.1
	google.golang.org/protobuf v1.34.2
)

require (
	github.com/cronokirby/saferith v0.33.0 // indirect
	github.com/golang-jwt/jwt/v5 v5.2.2 // indirect
)

replace github.com/teslamotors/vehicle-command => github.com/matthieu6010/vehicle-command v0.4.2-0.20260423100927-281b3a70caae
