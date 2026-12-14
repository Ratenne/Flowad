package main

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"hash"
	"math"
	"time"

	car "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/carserver"
	sig "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/signatures"
	vcp "github.com/teslamotors/vehicle-command/pkg/protocol/protobuf/universalmessage"
	"google.golang.org/protobuf/encoding/protowire"
	"google.golang.org/protobuf/proto"
)

// Only the generated wire types are shared with the sending SDK. Authentication
// is performed by the virtual vehicle using the standard library.
type vehicleSession struct {
	key     []byte
	epoch   []byte
	counter uint32
	started time.Time
}

type vcpMetadata struct{ hash.Hash }

func (m vcpMetadata) add(tag sig.Tag, value []byte) {
	m.Write([]byte{byte(tag), byte(len(value))})
	m.Write(value)
}
func (m vcpMetadata) number(tag sig.Tag, value uint32) {
	m.add(tag, binary.BigEndian.AppendUint32(nil, value))
}
func (m vcpMetadata) finish(payload []byte) []byte {
	m.Write([]byte{byte(sig.Tag_TAG_END)})
	m.Write(payload)
	return m.Sum(nil)
}
func (s *vehicleSession) mac(label string) vcpMetadata {
	subkey := hmac.New(sha256.New, s.key)
	subkey.Write([]byte(label))
	return vcpMetadata{hmac.New(sha256.New, subkey.Sum(nil))}
}

func (v *fakeVehicle) session(domain vcp.Domain, clientKey []byte) *vehicleSession {
	peer, err := ecdh.P256().NewPublicKey(clientKey)
	if err != nil {
		return nil
	}
	shared, err := v.key.ECDH(peer)
	if err != nil {
		return nil
	}
	digest := sha1.Sum(shared) // VCP derives the AES-128 key from the ECDH x-coordinate.
	s := &vehicleSession{key: digest[:16], epoch: randBytes()[:16], started: time.Now()}
	v.sessions[domain] = s
	return s
}

func timePhase(total **float64, start time.Time) {
	elapsed := float64(time.Since(start).Nanoseconds()) / float64(time.Millisecond)
	if *total == nil {
		*total = &elapsed
		return
	}
	**total += elapsed
}

func (v *fakeVehicle) handleVCP(raw []byte, pairedKey []byte) ([]byte, string) {
	var req vcp.RoutableMessage
	if proto.Unmarshal(raw, &req) != nil || len(req.GetUuid()) != 16 || len(req.GetFromDestination().GetRoutingAddress()) != 16 {
		return nil, "INVALID_PROTOBUF"
	}
	domain := req.GetToDestination().GetDomain()
	reply := &vcp.RoutableMessage{ToDestination: req.FromDestination, FromDestination: req.ToDestination, RequestUuid: req.Uuid, Uuid: randBytes()[:16]}
	pack := func(code string) ([]byte, string) { wire, _ := proto.Marshal(reply); return wire, code }
	fault := func(code vcp.MessageFault_E) ([]byte, string) {
		reply.SignedMessageStatus = &vcp.MessageStatus{OperationStatus: vcp.OperationStatus_E_OPERATIONSTATUS_ERROR, SignedMessageFault: code}
		return pack(code.String())
	}
	if domain != vcp.Domain_DOMAIN_INFOTAINMENT && domain != vcp.Domain_DOMAIN_VEHICLE_SECURITY {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_INVALID_DOMAINS)
	}
	if hello := req.GetSessionInfoRequest(); hello != nil {
		defer timePhase(&v.Trace.SessionMs, time.Now())
		if !v.Paired || !bytes.Equal(hello.PublicKey, pairedKey) {
			return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID)
		}
		session := v.session(domain, hello.PublicKey)
		if session == nil {
			return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_INVALID_SIGNATURE)
		}
		info, _ := proto.Marshal(&sig.SessionInfo{PublicKey: v.key.PublicKey().Bytes(), Epoch: session.epoch})
		mac := session.mac("session info")
		mac.add(sig.Tag_TAG_SIGNATURE_TYPE, []byte{byte(sig.SignatureType_SIGNATURE_TYPE_HMAC)})
		mac.add(sig.Tag_TAG_PERSONALIZATION, []byte(v.VIN))
		mac.add(sig.Tag_TAG_CHALLENGE, req.Uuid)
		reply.Payload = &vcp.RoutableMessage_SessionInfo{SessionInfo: info}
		reply.SubSigData = &vcp.RoutableMessage_SignatureData{SignatureData: &sig.SignatureData{
			SigType: &sig.SignatureData_SessionInfoTag{SessionInfoTag: &sig.HMAC_Signature_Data{Tag: mac.finish(info)}}}}
		v.Trace.Handshakes++
		return pack("")
	}
	v.Trace.Attempts++
	verifyStarted := time.Now()
	defer func() {
		if v.Trace.SignatureMs == nil {
			timePhase(&v.Trace.SignatureMs, verifyStarted)
		}
	}()
	signature := req.GetSignatureData()
	if !v.Paired || !bytes.Equal(signature.GetSignerIdentity().GetPublicKey(), pairedKey) {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_UNKNOWN_KEY_ID)
	}
	s := v.sessions[domain]
	signed := signature.GetHMAC_PersonalizedData()
	if s == nil || signed == nil || !bytes.Equal(signed.Epoch, s.epoch) {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_INCORRECT_EPOCH)
	}
	if signed.Counter <= s.counter {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_REPEATED_COUNTER)
	}
	age := uint32(time.Since(s.started) / time.Second)
	if signed.ExpiresAt < age {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_TIME_EXPIRED)
	}
	if signed.ExpiresAt > age+60 {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_TIME_TO_LIVE_TOO_LONG)
	}
	payload := req.GetProtobufMessageAsBytes()
	mac := s.mac("authenticated command")
	mac.add(sig.Tag_TAG_SIGNATURE_TYPE, []byte{byte(sig.SignatureType_SIGNATURE_TYPE_HMAC_PERSONALIZED)})
	mac.add(sig.Tag_TAG_DOMAIN, []byte{byte(domain)})
	mac.add(sig.Tag_TAG_PERSONALIZATION, []byte(v.VIN))
	mac.add(sig.Tag_TAG_EPOCH, s.epoch)
	mac.number(sig.Tag_TAG_EXPIRES_AT, signed.ExpiresAt)
	mac.number(sig.Tag_TAG_COUNTER, signed.Counter)
	if req.Flags != 0 {
		mac.number(sig.Tag_TAG_FLAGS, req.Flags)
	}
	receivedTag := signed.Tag
	if v.Scenario == "bad-vcp-hmac" && len(receivedTag) > 0 {
		receivedTag = bytes.Clone(receivedTag)
		receivedTag[0] ^= 1
	}
	if !hmac.Equal(receivedTag, mac.finish(payload)) {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_INVALID_SIGNATURE)
	}
	s.counter = signed.Counter
	v.Trace.HMACVerified = true
	timePhase(&v.Trace.SignatureMs, verifyStarted)
	decodeStarted := time.Now()
	var action car.Action
	if v.Scenario == "bad-protobuf" {
		payload = []byte{0xff}
	}
	decodeErr := proto.Unmarshal(payload, &action)
	timePhase(&v.Trace.ProtobufMs, decodeStarted)
	if decodeErr != nil || domain != vcp.Domain_DOMAIN_INFOTAINMENT {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_INVALID_COMMAND)
	}
	vehicleAction := action.GetVehicleAction()
	if vehicleAction == nil {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_INVALID_COMMAND)
	}
	navStarted := time.Now()
	if nav := vehicleAction.GetNavigationWaypointsRequest(); nav != nil && nav.Waypoints != "" {
		v.Trace.Protobuf = "NavigationWaypointsRequest"
		v.updateNavigation(nav.Waypoints)
	} else if lat, lon, ok := decodeSimulatorGPS(vehicleAction.ProtoReflect().GetUnknown()); ok {
		v.Trace.Protobuf = "NavigationGpsRequest"
		v.updateNavigation(fmt.Sprintf("%f,%f", lat, lon))
	} else {
		return fault(vcp.MessageFault_E_MESSAGEFAULT_ERROR_INVALID_COMMAND)
	}
	timePhase(&v.Trace.NavigationMs, navStarted)
	response, _ := proto.Marshal(&car.Response{ActionStatus: &car.ActionStatus{}})
	if req.Flags&(1<<vcp.Flags_FLAG_ENCRYPT_RESPONSE) != 0 {
		const counter = 1 // A WAYPOINTS request has exactly one response.
		metadata := vcpMetadata{sha256.New()}
		metadata.add(sig.Tag_TAG_SIGNATURE_TYPE, []byte{byte(sig.SignatureType_SIGNATURE_TYPE_AES_GCM_RESPONSE)})
		metadata.add(sig.Tag_TAG_DOMAIN, []byte{byte(domain)})
		metadata.add(sig.Tag_TAG_PERSONALIZATION, []byte(v.VIN))
		metadata.number(sig.Tag_TAG_COUNTER, counter)
		metadata.number(sig.Tag_TAG_FLAGS, reply.Flags)
		metadata.add(sig.Tag_TAG_REQUEST_HASH, append([]byte{byte(sig.SignatureType_SIGNATURE_TYPE_HMAC_PERSONALIZED)}, signed.Tag...))
		metadata.number(sig.Tag_TAG_FAULT, 0)
		block, _ := aes.NewCipher(s.key)
		aead, _ := cipher.NewGCM(block)
		nonce := make([]byte, aead.NonceSize())
		if _, err := rand.Read(nonce); err != nil {
			return nil, "SIMULATOR_FAILURE"
		}
		encrypted := aead.Seal(nil, nonce, response, metadata.finish(nil))
		end := len(encrypted) - aead.Overhead()
		response = encrypted[:end]
		reply.SubSigData = &vcp.RoutableMessage_SignatureData{SignatureData: &sig.SignatureData{
			SigType: &sig.SignatureData_AES_GCM_ResponseData{AES_GCM_ResponseData: &sig.AES_GCM_Response_Signature_Data{Counter: counter, Nonce: nonce, Tag: encrypted[end:]}}}}
	}
	reply.Payload = &vcp.RoutableMessage_ProtobufMessageAsBytes{ProtobufMessageAsBytes: response}
	return pack("")
}

// The simulator reads the GPS message independently of the sender's encoder.
// This fixture supports only the replacement order used by T-06D.
func decodeSimulatorGPS(wire []byte) (lat, lon float64, ok bool) {
	tag, kind, n := protowire.ConsumeTag(wire)
	if n < 0 || tag != 53 || kind != protowire.BytesType {
		return 0, 0, false
	}
	payload, length := protowire.ConsumeBytes(wire[n:])
	if length < 0 || n+length != len(wire) {
		return 0, 0, false
	}
	var last protowire.Number
	for len(payload) > 0 {
		field, fieldKind, tagSize := protowire.ConsumeTag(payload)
		if tagSize < 0 || field <= last || field > 2 || fieldKind != protowire.Fixed64Type {
			return 0, 0, false
		}
		value, valueSize := protowire.ConsumeFixed64(payload[tagSize:])
		if valueSize < 0 {
			return 0, 0, false
		}
		if field == 1 {
			lat = math.Float64frombits(value)
		} else {
			lon = math.Float64frombits(value)
		}
		last = field
		payload = payload[tagSize+valueSize:]
	}
	return lat, lon, validGPSCoordinates(lat, lon)
}
