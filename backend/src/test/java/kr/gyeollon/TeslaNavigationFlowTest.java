package kr.gyeollon;
import com.fasterxml.jackson.databind.*;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.*;
import java.util.*;
import java.util.concurrent.*;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
class TeslaNavigationFlowTest {
 private Routing.Route destinationRoute(){
  var road=mock(Routing.Route.class);
  when(road.points()).thenReturn(List.of(
   new Routing.Point(0,"ORIGIN","Origin",35.1796,129.0756,"USER_INPUT","NOT_VERIFIED",null),
   new Routing.Point(1,"DESTINATION","Destination",35.19612,129.2133,"OSRM / OpenStreetMap","PROVIDER_SNAP_ACCESS_UNVERIFIED",null)));
  return road;
 }
 @Test void previewRejectsEstimatesAndBindsVehicleWithSingleUse()throws Exception{
  var integration=mock(TeslaIntegration.class);var routing=mock(Routing.class);var request=new MockHttpServletRequest();request.setSecure(true);
  var controller=new TeslaStatusController(integration,routing);var status=controller.status(request).getBody();request.addHeader("X-CSRF-Token",status.get("csrf"));
  when(integration.selected(any())).thenReturn("selected-car");
  var estimated=new Routing(new ObjectMapper(),new Routing.MockProvider()).create("paju",37.5,127,37.5,127,0);
  when(routing.create(anyString(),anyDouble(),anyDouble(),anyDouble(),anyDouble(),anyInt())).thenReturn(estimated);
  var input=new TeslaStatusController.PreviewRequest("paju",37.5,127.0);
  assertEquals("ROAD_ROUTE_REQUIRED",assertThrows(TeslaIntegration.Failure.class,()->controller.preview(request,input)).code);
  var road=new Routing.Route(estimated.points(),estimated.legs(),estimated.distanceKm(),estimated.drivingSeconds(),0,estimated.totalSeconds(),"ROAD_ROUTED","test",estimated.generatedAt(),"PROVIDER_GEOMETRY","HIGHLIGHT_ONLY",List.of());
  when(routing.create(anyString(),anyDouble(),anyDouble(),anyDouble(),anyDouble(),anyInt())).thenReturn(road);
  var preview=(Map<?,?>)controller.preview(request,input).getBody();String id=(String)preview.get("planId");
  when(integration.sendDestination(any(),any(),anyLong())).thenReturn("REQUEST_ACCEPTED");
  assertEquals("UNSUPPORTED",preview.get("multiStopStatus"));
  assertEquals("MULTI_STOP_UNSUPPORTED",assertThrows(TeslaIntegration.Failure.class,
    ()->controller.send(request,new TeslaStatusController.SendRequest(id,1,false))).code);
  verify(integration,never()).sendDestination(any(),any(),anyLong());
  var send=new TeslaStatusController.SendRequest(id,1,true);
  var sent=(Map<?,?>)controller.send(request,send).getBody();
  assertEquals(TeslaStatusController.CommandStatus.API_ACCEPTED,sent.get("status"));
  assertEquals(TeslaStatusController.VehicleStatus.VEHICLE_NOT_CONFIRMED,sent.get("vehicleStatus"));
  assertEquals(id,((Map<?,?>)controller.preview(request,input).getBody()).get("planId"));
  assertThrows(TeslaIntegration.Failure.class,()->controller.send(request,send));
  var confirmed=(Map<?,?>)controller.confirm(request,new TeslaStatusController.ConfirmRequest(id,1,true)).getBody();assertEquals(TeslaStatusController.VehicleStatus.VEHICLE_CONFIRMED,confirmed.get("vehicleStatus"));assertEquals(false,confirmed.get("automaticallyVerified"));
  verify(integration,times(1)).sendDestination(any(),any(),anyLong());
  when(integration.selected(any())).thenReturn("other-car");assertEquals("PLAN_EXPIRED",assertThrows(TeslaIntegration.Failure.class,()->controller.send(request,send)).code);
 }
 @Test void csrfAndHttpsRejectBeforeSending()throws Exception{
  var integration=mock(TeslaIntegration.class);var controller=new TeslaStatusController(integration,mock(Routing.class));var req=new MockHttpServletRequest();
  assertEquals("HTTPS_REQUIRED",assertThrows(TeslaIntegration.Failure.class,()->controller.send(req,new TeslaStatusController.SendRequest("x",1,true))).code);
  req.setSecure(true);assertEquals("INVALID_CSRF",assertThrows(TeslaIntegration.Failure.class,()->controller.send(req,new TeslaStatusController.SendRequest("x",1,true))).code);verifyNoInteractions(integration);
 }
 @Test void bindsTheSpringPlanToTheWorkerVerifiedCoordinatesAndExpiry()throws Exception{
  var integration=mock(TeslaIntegration.class);var dynamic=mock(DynamicApiProxy.class);
  var controller=new TeslaStatusController(integration,mock(Routing.class));
  org.springframework.test.util.ReflectionTestUtils.setField(controller,"dynamic",dynamic);
  var request=new MockHttpServletRequest();request.setSecure(true);
  request.addHeader("X-CSRF-Token",controller.status(request).getBody().get("csrf"));
  when(integration.selected(any())).thenReturn("car");
  var mapper=new ObjectMapper();
  var route=new Routing.Route(destinationRoute().points(),List.of(new Routing.Leg(0,1,1,60,null)),
   1,60,0,60,"ROAD_ROUTED","test","2026-12-02T00:00:00Z","NOT_AVAILABLE","UNAVAILABLE",List.of());
  long expiry=System.currentTimeMillis()/1000+60;
  var verified=mapper.createObjectNode().put("roadVerified",true).put("expiresAt",expiry);
  verified.set("route",mapper.valueToTree(route));
  doReturn(org.springframework.http.ResponseEntity.ok(verified)).when(dynamic)
   .post(eq("/api/navigation/verify"),argThat(input->input.path("ticket").asText().equals("worker-signed-ticket")&&input.path("reuseRoadProof").asBoolean()));
  var preview=new TeslaStatusController.PreviewRequest(null,null,null,"worker-signed-ticket",null,null,null,null,null);
  var plan=(Map<?,?>)controller.preview(request,preview).getBody();
  when(integration.sendDestination(any(),any(),anyLong())).thenReturn("REQUEST_ACCEPTED");
  controller.send(request,new TeslaStatusController.SendRequest((String)plan.get("planId"),1,true));
  verify(integration).sendDestination(any(),argThat(stop->stop.latitude()==35.19612&&stop.longitude()==129.2133),eq(expiry*1000));
 }
 @Test void commandRequiresGrantedScopeAndOnlineVehicle()throws Exception{
  var gateway=mock(TeslaIntegration.Gateway.class);var mapper=new ObjectMapper();
  when(gateway.token(any())).thenReturn(mapper.readTree("{\"access_token\":\"test\",\"refresh_token\":\"test\",\"expires_in\":3600,\"scope\":\"vehicle_cmds\"}"));
  var integration=new TeslaIntegration("id","secret","https://example.test/callback",gateway,java.time.Clock.systemUTC());var s=new TeslaIntegration.Session();
  String url=integration.begin(s,false,true);String state=java.net.URLDecoder.decode(url.substring(url.indexOf("&state=")+7).split("&")[0],java.nio.charset.StandardCharsets.UTF_8);integration.callback(s,state,"code",null);
  when(gateway.get(eq("/api/1/users/region"),anyString())).thenReturn(mapper.readTree("{\"response\":{\"fleet_api_base_url\":\""+TeslaIntegration.AUDIENCE+"\"}}"));
  when(gateway.get(eq("/api/1/vehicles"),anyString())).thenReturn(mapper.readTree("{\"response\":[{\"vin\":\"TEST\"}]}"));integration.select(s,integration.vehicles(s).get(0).id());
  when(gateway.get(eq("/api/1/vehicles/TEST"),anyString())).thenReturn(mapper.readTree("{\"response\":{\"state\":\"asleep\"}}"));var stop=new VehicleNavigationAdapter.Stop(1,"RETURN","home",37.5,127);
  assertEquals("OFFLINE_OR_ASLEEP",assertThrows(TeslaIntegration.Failure.class,()->integration.sendDestination(s,stop,Long.MAX_VALUE)).code);verify(gateway,never()).command(anyString(),anyString(),any());
  when(gateway.get(eq("/api/1/vehicles/TEST"),anyString())).thenReturn(mapper.readTree("{\"response\":{\"state\":\"online\"}}"));when(gateway.command(anyString(),anyString(),any())).thenReturn(mapper.readTree("{\"response\":{\"result\":true}}"));assertEquals("REQUEST_ACCEPTED",integration.sendDestination(s,stop,Long.MAX_VALUE));
  verify(gateway).command(eq("/api/1/vehicles/TEST/command/navigation_gps_request"),eq("test"),argThat(body->body.equals(Map.of("lat",37.5,"lon",127.0,"order",0))));
  assertEquals("INVALID_DESTINATION",assertThrows(TeslaIntegration.Failure.class,()->integration.sendDestination(s,new VehicleNavigationAdapter.Stop(1,"DESTINATION","invalid",Double.NaN,127),Long.MAX_VALUE)).code);
  assertEquals("PLAN_EXPIRED",assertThrows(TeslaIntegration.Failure.class,()->integration.sendDestination(s,stop,0)).code);
  verify(gateway,times(1)).command(anyString(),anyString(),any());
  assertEquals("COMMAND_PERMISSION_REQUIRED",assertThrows(TeslaIntegration.Failure.class,()->integration.sendDestination(new TeslaIntegration.Session(),stop,Long.MAX_VALUE)).code);
 }
 @Test void destinationPreviewKeepsAddressAndVehicleBinding()throws Exception{
  var integration=mock(TeslaIntegration.class);var routing=mock(Routing.class);var req=new MockHttpServletRequest();req.setSecure(true);
  var controller=new TeslaStatusController(integration,routing);req.addHeader("X-CSRF-Token",controller.status(req).getBody().get("csrf"));
  when(integration.selected(any())).thenReturn("model-y-session-id");
  var road=destinationRoute();when(routing.destination(anyString(),anyDouble(),anyDouble(),anyDouble(),anyDouble())).thenReturn(road);
  var input=new TeslaStatusController.DestinationRequest("롯데월드 어드벤처 부산","부산광역시 기장군 기장읍 동부산관광로 42",35.19602,129.2132,35.1796,129.0756);
  var result=(Map<?,?>)controller.destination(req,input).getBody();
  var stops=(java.util.List<VehicleNavigationAdapter.Stop>)result.get("stops");assertEquals(1,stops.size());assertTrue(stops.get(0).navigationText().contains("동부산관광로 42"));
  when(integration.sendDestination(any(),any(),anyLong())).thenReturn("REQUEST_ACCEPTED");controller.send(req,new TeslaStatusController.SendRequest((String)result.get("planId"),1,true));
  verify(integration).sendDestination(any(),argThat(stop->stop.latitude()==35.19612&&stop.longitude()==129.2133),anyLong());
 }
 @Test void oauthRequiresRequestedScopesEvenWhenTokenOmitsScope()throws Exception{
  var gateway=mock(TeslaIntegration.Gateway.class);var mapper=new ObjectMapper();
  when(gateway.token(any())).thenReturn(mapper.readTree("{\"access_token\":\"test\",\"refresh_token\":\"test\",\"expires_in\":3600}"));
  var integration=new TeslaIntegration("id","secret","https://example.test/callback",gateway,java.time.Clock.systemUTC());var session=new TeslaIntegration.Session();
  String url=integration.begin(session,false,true);assertTrue(url.contains("require_requested_scopes=true"));assertTrue(url.contains("vehicle_cmds"));
  String state=java.net.URLDecoder.decode(url.substring(url.indexOf("&state=")+7).split("&")[0],java.nio.charset.StandardCharsets.UTF_8);integration.callback(session,state,"code",null);
  assertEquals("NO_VEHICLE_SELECTED",assertThrows(TeslaIntegration.Failure.class,()->integration.sendDestination(session,new VehicleNavigationAdapter.Stop(1,"DESTINATION","test",0,0),Long.MAX_VALUE)).code);
 }

 @Test void checksOnlyFreshActiveDestinationFromExistingLocationRead()throws Exception{
  var gateway=mock(TeslaIntegration.Gateway.class);var mapper=new ObjectMapper();
  var clock=mock(java.time.Clock.class);
  var at=new java.util.concurrent.atomic.AtomicLong(1_800_000_000_000L);
  when(clock.millis()).thenAnswer(call->at.get());
  when(clock.instant()).thenAnswer(call->java.time.Instant.ofEpochMilli(at.get()));
  when(gateway.token(any())).thenReturn(mapper.readTree("{\"access_token\":\"test\",\"refresh_token\":\"test\",\"expires_in\":3600}"));
  var integration=new TeslaIntegration("id","secret","https://example.test/callback",gateway,clock);var session=new TeslaIntegration.Session();
  String url=integration.begin(session,true,true);
  String state=new java.net.URI(url).getQuery().split("&state=")[1].split("&")[0];
  integration.callback(session,state,"code",null);
  String base="/api/1/vehicles/TEST";
  when(gateway.get(eq("/api/1/vehicles"),anyString())).thenReturn(mapper.readTree("{\"response\":[{\"vin\":\"TEST\"}]}"));
  String vehicle=integration.vehicles(session).get(0).id();integration.select(session,vehicle);
  when(gateway.get(eq(base),anyString())).thenReturn(mapper.readTree("{\"response\":{\"state\":\"online\"}}"));
  String location=base+"/vehicle_data?endpoints=location_data";
  var stop=new VehicleNavigationAdapter.Stop(1,"DESTINATION","test",37,127);
  when(gateway.get(eq(location),anyString())).thenAnswer(call->mapper.readTree(
   "{\"response\":{\"drive_state\":{\"latitude\":37,\"longitude\":127,\"timestamp\":"+at.get()+",\"active_route_latitude\":37,\"active_route_longitude\":127}}}"));
  integration.location(session);
  assertEquals(TeslaIntegration.DestinationBaseline.MATCHED,integration.destinationBaseline(session,vehicle,stop));
  long acceptedAt=at.get();
  assertFalse(integration.observesNewDestination(session,vehicle,stop,acceptedAt));
  at.addAndGet(1_000);
  integration.location(session);
  assertTrue(integration.observesNewDestination(session,vehicle,stop,acceptedAt));
  doThrow(new TeslaIntegration.Failure("SERVICE_UNAVAILABLE")).when(gateway).get(eq(location),anyString());
  assertThrows(TeslaIntegration.Failure.class,()->integration.location(session));
  assertFalse(integration.observesNewDestination(session,vehicle,stop,acceptedAt));
  verify(gateway,times(3)).get(eq(location),anyString());
  verify(gateway,never()).command(anyString(),anyString(),any());
 }

 @Test void failuresRemainDistinctAndTimeoutBlocksAnotherPlan()throws Exception {
  var integration=mock(TeslaIntegration.class);
  var routing=mock(Routing.class);
  var req=new MockHttpServletRequest();req.setSecure(true);
  var controller=new TeslaStatusController(integration,routing);
  req.addHeader("X-CSRF-Token",controller.status(req).getBody().get("csrf"));
  when(integration.selected(any())).thenReturn("selected-car");
  var road=destinationRoute();when(routing.destination(anyString(),anyDouble(),anyDouble(),anyDouble(),anyDouble())).thenReturn(road);
  var input=new TeslaStatusController.DestinationRequest("Destination","Address",35.1,129.2,35.2,129.1);
  for(String error:List.of("REAUTH_REQUIRED","COMMAND_TIMEOUT","COMMAND_REJECTED")){
   var preview=(Map<?,?>)controller.destination(req,input).getBody();
   String id=(String)preview.get("planId");
   if(error.equals("COMMAND_REJECTED"))doReturn("FAILED").when(integration).sendDestination(any(),any(),anyLong());
   else doThrow(new TeslaIntegration.Failure(error)).when(integration).sendDestination(any(),any(),anyLong());
   var sent=(Map<?,?>)controller.send(req,new TeslaStatusController.SendRequest(id,1,true)).getBody();
   assertEquals(TeslaStatusController.CommandStatus.API_FAILED,sent.get("status"));
   assertEquals(error,sent.get("error"));
   assertEquals(TeslaStatusController.VehicleStatus.VEHICLE_NOT_CONFIRMED,sent.get("vehicleStatus"));
   assertEquals(error.equals("COMMAND_TIMEOUT"),sent.get("requiresVehicleCheck"));
   if(error.equals("COMMAND_TIMEOUT")){
    assertEquals(id,((Map<?,?>)controller.destination(req,input).getBody()).get("planId"));
    controller.confirm(req,new TeslaStatusController.ConfirmRequest(id,1,false));
   }
  }
  verify(integration,times(3)).sendDestination(any(),any(),anyLong());
 }

 @Test void simultaneousRequestsSendOnlyOneCommand()throws Exception {
  var integration=mock(TeslaIntegration.class);
  var routing=mock(Routing.class);
  var req=new MockHttpServletRequest();req.setSecure(true);
  var controller=new TeslaStatusController(integration,routing);
  req.addHeader("X-CSRF-Token",controller.status(req).getBody().get("csrf"));
  when(integration.selected(any())).thenReturn("selected-car");
  var road=destinationRoute();when(routing.destination(anyString(),anyDouble(),anyDouble(),anyDouble(),anyDouble())).thenReturn(road);
  var input=new TeslaStatusController.DestinationRequest("Destination","Address",35.1,129.2,35.2,129.1);
  var preview=(Map<?,?>)controller.destination(req,input).getBody();
  var send=new TeslaStatusController.SendRequest((String)preview.get("planId"),1,true);
  var firstCommand=new CountDownLatch(1);
  var release=new CountDownLatch(1);
  when(integration.sendDestination(any(),any(),anyLong())).thenAnswer(call->{
   firstCommand.countDown();
   assertTrue(release.await(5,TimeUnit.SECONDS));
   return "REQUEST_ACCEPTED";
  });
  var pool=Executors.newFixedThreadPool(2);
  try{
   var first=pool.submit(()->controller.send(req,send));
   assertTrue(firstCommand.await(5,TimeUnit.SECONDS));
   var duplicate=pool.submit(()->assertThrows(TeslaIntegration.Failure.class,()->controller.send(req,send)).code);
   release.countDown();
   assertEquals(TeslaStatusController.CommandStatus.API_ACCEPTED,((Map<?,?>)first.get(5,TimeUnit.SECONDS).getBody()).get("status"));
   assertEquals("DUPLICATE_OR_UNCONFIRMED_COMMAND",duplicate.get(5,TimeUnit.SECONDS));
   verify(integration).sendDestination(any(),any(),anyLong());
  }finally{release.countDown();pool.shutdownNow();}
 }
}
