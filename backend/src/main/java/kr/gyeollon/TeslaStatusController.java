package kr.gyeollon;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.node.ObjectNode;
import jakarta.servlet.http.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.*;
import org.springframework.web.bind.annotation.*;
import java.security.*;
import java.time.Clock;
import java.util.*;

@RestController @RequestMapping("/api/tesla")
public class TeslaStatusController {
 @org.springframework.beans.factory.annotation.Autowired(required=false) private DynamicApiProxy dynamic;
 private static final String SESSION="tesla", CSRF="tesla_csrf";
 private static final int CONNECTED_SESSION_SECONDS=30*24*60*60;
 private final Routing routing; private final boolean commandConfigured; private final TeslaIntegration integration; private final SecureRandom random=new SecureRandom();
 @org.springframework.beans.factory.annotation.Autowired
 public TeslaStatusController(@Value("${TESLA_CLIENT_ID:}") String id,@Value("${TESLA_CLIENT_SECRET:}") String secret,@Value("${TESLA_REDIRECT_URI:}") String redirect,@Value("${TESLA_COMMAND_PROXY_URL:}") String proxy,ObjectMapper mapper,Routing routing){this.routing=routing;this.commandConfigured=!id.isBlank()&&!secret.isBlank()&&!redirect.isBlank();integration=new TeslaIntegration(id,secret,redirect,new TeslaIntegration.HttpGateway(mapper,proxy),Clock.systemUTC());}
 TeslaStatusController(TeslaIntegration integration,Routing routing){this.integration=integration;this.routing=routing;this.commandConfigured=true;}
 private TeslaIntegration.Session session(HttpSession h){synchronized(h){var s=(TeslaIntegration.Session)h.getAttribute(SESSION);if(s==null){s=new TeslaIntegration.Session();h.setAttribute(SESSION,s);}return s;}}
 private String csrf(HttpSession s){synchronized(s){String t=(String)s.getAttribute(CSRF);if(t==null){byte[] bytes=new byte[32];random.nextBytes(bytes);t=Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);s.setAttribute(CSRF,t);}return t;}}
 private void requireSecure(HttpServletRequest req) throws TeslaIntegration.Failure {if(!req.isSecure())throw new TeslaIntegration.Failure("HTTPS_REQUIRED");}
 private void verify(HttpServletRequest req)throws TeslaIntegration.Failure{requireSecure(req);String a=(String)req.getSession().getAttribute(CSRF),b=req.getHeader("X-CSRF-Token");if(a==null||b==null||!MessageDigest.isEqual(a.getBytes(java.nio.charset.StandardCharsets.UTF_8),b.getBytes(java.nio.charset.StandardCharsets.UTF_8)))throw new TeslaIntegration.Failure("INVALID_CSRF");}
 @GetMapping("/status") public ResponseEntity<Map<String,Object>> status(HttpServletRequest req)throws TeslaIntegration.Failure{
  HttpSession h=req.getSession();var s=session(h);
  if(req.isSecure()&&commandConfigured)integration.reuseConnection(s,false,false);
  Map<String,Object> payload=new HashMap<>(Map.of("connection",integration.connected(s)?"CONNECTED":"NOT_CONNECTED","locationReady",req.isSecure()&&integration.locationReady(s),"navigation",commandConfigured?"SINGLE_DESTINATION":"NOT_CONFIGURED","csrf",csrf(h),"secure",req.isSecure(),"message","단일 목적지 GPS 전송 후 차량 화면에서 경로 안내를 확인하세요."));
  if(req.isSecure())payload.putAll(integration.connectionDetails(s));
  return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(payload);
 }
 @PostMapping("/authorize") public ResponseEntity<Map<String,String>> authorize(HttpServletRequest req,@RequestParam(defaultValue="false") boolean location,@RequestParam(defaultValue="false") boolean commands,@RequestParam(defaultValue="") String returnTo)throws TeslaIntegration.Failure{
  verify(req);HttpSession h=req.getSession();var s=session(h);
  String target="check".equals(returnTo)?"/tesla-check.html":"/";
  if(integration.reuseConnection(s,location,commands))return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of("url",req.getContextPath()+target));
  h.setAttribute("tesla_return",target);
  return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of("url",integration.begin(s,location,commands)));
 }
 @GetMapping("/callback") public ResponseEntity<Void> callback(HttpServletRequest req,@RequestParam(required=false) String state,@RequestParam(required=false) String code,@RequestParam(required=false) String error)throws TeslaIntegration.Failure{requireSecure(req);HttpSession h=req.getSession();integration.callback(session(h),state,code,error);req.changeSessionId();h.setMaxInactiveInterval(CONNECTED_SESSION_SECONDS);Object target=h.getAttribute("tesla_return");h.removeAttribute("tesla_return");return ResponseEntity.status(303).header("Location",req.getContextPath()+("/tesla-check.html".equals(target)?"/tesla-check.html":"/")).header("Referrer-Policy","no-referrer").cacheControl(CacheControl.noStore()).build();}
 @PostMapping("/disconnect") public ResponseEntity<Void> disconnect(HttpServletRequest req)throws TeslaIntegration.Failure {verify(req);integration.disconnect(session(req.getSession()));req.getSession().invalidate();return ResponseEntity.noContent().build();}
 @PostMapping("/vehicles") public ResponseEntity<?> vehicles(HttpServletRequest req)throws TeslaIntegration.Failure{verify(req);return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(integration.vehicles(session(req.getSession())));}
 record Selection(String id){}
 @PostMapping("/select") public ResponseEntity<Void> select(HttpServletRequest req,@RequestBody Selection selection)throws TeslaIntegration.Failure{verify(req);integration.select(session(req.getSession()),selection.id());return ResponseEntity.noContent().build();}
 @PostMapping("/reading") public ResponseEntity<?> reading(HttpServletRequest req)throws TeslaIntegration.Failure{verify(req);return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(integration.reading(session(req.getSession())));}
 @PostMapping("/location") public ResponseEntity<?> location(HttpServletRequest req)throws TeslaIntegration.Failure{
  verify(req);
  var owner=session(req.getSession());
  synchronized(owner){
   var reading=integration.location(owner);
   Plan p=storedPlan(req);
   if(p!=null&&p.pending&&p.status==CommandStatus.API_ACCEPTED&&p.baseline==TeslaIntegration.DestinationBaseline.DIFFERENT
       &&integration.observesNewDestination(owner,p.vehicle,p.stops.get(p.attempted-1),p.acceptedAt)){
    p.pending=false;p.vehicleStatus=VehicleStatus.VEHICLE_CONFIRMED;p.confirmationSource="VEHICLE_DATA";
    var mapper=new ObjectMapper();
    ObjectNode data=mapper.valueToTree(reading);
    data.set("navigationConfirmation",mapper.valueToTree(commandOutcome(p)));
    return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(data);
   }
   return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(reading);
  }
 }

 record PreviewRequest(String courseId,Double latitude,Double longitude,String ticket,String vehicleType,Double batteryPercent,Double estimatedRangeKm,Double reservePercent,Boolean walking,Integer availableMinutes){
  PreviewRequest(String courseId,Double latitude,Double longitude){this(courseId,latitude,longitude,null,null,null,null,null,null,null);}
  PreviewRequest(String courseId,Double latitude,Double longitude,String ticket,String vehicleType,Double batteryPercent,Double estimatedRangeKm,Boolean walking,Integer availableMinutes){this(courseId,latitude,longitude,ticket,vehicleType,batteryPercent,estimatedRangeKm,null,walking,availableMinutes);}
 }
 record SendRequest(String planId,int order,boolean replaceDestination){}
 record ConfirmRequest(String planId,int order,boolean matched){}
 enum CommandStatus { NOT_SENT, SENDING, API_ACCEPTED, API_FAILED }
 enum VehicleStatus { VEHICLE_NOT_CONFIRMED, VEHICLE_CONFIRMED }
 static class Plan {
  final String id=UUID.randomUUID().toString();
  final String vehicle;
  final long expires;
  final List<VehicleNavigationAdapter.Stop> stops;
  int attempted;
  CommandStatus status=CommandStatus.NOT_SENT;
  VehicleStatus vehicleStatus=VehicleStatus.VEHICLE_NOT_CONFIRMED;
  boolean pending;
  String error;
  TeslaIntegration.DestinationBaseline baseline;
  long acceptedAt;
  String confirmationSource="NONE";
  Plan(String vehicle,List<VehicleNavigationAdapter.Stop> stops,long proofExpiresAt){this.vehicle=vehicle;this.stops=stops;this.expires=Math.min(System.currentTimeMillis()+300000,proofExpiresAt);}
 }
 @PostMapping("/navigation/preview") public ResponseEntity<?> preview(HttpServletRequest req,@RequestBody PreviewRequest input)throws Exception {
  verify(req);
  var pending=pendingPreview(req);
  if(pending!=null)return pending;
  String vehicle=integration.selected(session(req.getSession()));
  if(input.ticket()!=null){
   if(dynamic==null)throw new TeslaIntegration.Failure("ROAD_ROUTE_REQUIRED");
   var conditions=new ObjectMapper().createObjectNode().put("ticket",input.ticket()).put("reuseRoadProof",true).put("vehicleType",input.vehicleType()==null?"ev":input.vehicleType());
   if(input.batteryPercent()!=null)conditions.put("batteryPercent",input.batteryPercent());if(input.estimatedRangeKm()!=null)conditions.put("estimatedRangeKm",input.estimatedRangeKm());if(input.walking()!=null)conditions.put("walking",input.walking());if(input.availableMinutes()!=null)conditions.put("availableMinutes",input.availableMinutes());
   if(input.reservePercent()!=null)conditions.put("reservePercent",input.reservePercent());
   var verified=dynamic.post("/api/navigation/verify",conditions);
   if(!verified.getStatusCode().is2xxSuccessful())return verified;
   var body=(com.fasterxml.jackson.databind.JsonNode)verified.getBody();
   if(body==null||!body.path("roadVerified").asBoolean()||!body.path("expiresAt").isIntegralNumber())throw new TeslaIntegration.Failure("ROAD_ROUTE_REQUIRED");
   Routing.Route route=new ObjectMapper().disable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES).treeToValue(body.path("route"),Routing.Route.class);
   if(!"ROAD_ROUTED".equals(route.status()))throw new TeslaIntegration.Failure("ROAD_ROUTE_REQUIRED");
   return savePreview(req,vehicle,route,new TeslaNavigationAdapter().prepare(route).stops(),body.path("expiresAt").asLong()*1000);
  }
  validateCoordinates(input.latitude(),input.longitude());
  Routing.Route route=routing.create(input.courseId(),input.latitude(),input.longitude(),input.latitude(),input.longitude(),0);
  if(!"ROAD_ROUTED".equals(route.status()))throw new TeslaIntegration.Failure("ROAD_ROUTE_REQUIRED");
  return savePreview(req,vehicle,route,new TeslaNavigationAdapter().prepare(route).stops(),Long.MAX_VALUE);
 }
 record DestinationRequest(String name,String address,Double latitude,Double longitude,Double originLatitude,Double originLongitude){}
 @PostMapping("/navigation/destination/preview") public ResponseEntity<?> destination(HttpServletRequest req,@RequestBody DestinationRequest input)throws Exception {
  verify(req);
  var pending=pendingPreview(req);
  if(pending!=null)return pending;
  if(input.address()!=null&&(input.address().isBlank()||input.address().length()>300))throw new TeslaIntegration.Failure("INVALID_DESTINATION");
  validateCoordinates(input.latitude(),input.longitude());
  validateCoordinates(input.originLatitude(),input.originLongitude());
  String vehicle=integration.selected(session(req.getSession()));
  Routing.Route route=routing.destination(input.name(),input.latitude(),input.longitude(),input.originLatitude(),input.originLongitude());
  var point=route.points().get(1);
  var stop=input.address()==null?new VehicleNavigationAdapter.Stop(1,"DESTINATION",point.name(),point.latitude(),point.longitude()):
   new VehicleNavigationAdapter.Stop(1,"DESTINATION",point.name(),point.latitude(),point.longitude(),input.name()+", "+input.address());
  return savePreview(req,vehicle,route,List.of(stop),Long.MAX_VALUE);
 }
 private void validateCoordinates(Double latitude,Double longitude)throws Routing.RoutingFailure {
  if(latitude==null||longitude==null)throw new Routing.RoutingFailure("INVALID_WAYPOINT");
  Routing.validCoordinate(latitude,longitude);
 }
 private Plan storedPlan(HttpServletRequest req){
  return req.getSession().getAttribute("tesla_plan") instanceof Plan p?p:null;
 }
 private ResponseEntity<?> pendingPreview(HttpServletRequest req)throws TeslaIntegration.Failure {
  if(!commandConfigured)throw new TeslaIntegration.Failure("COMMAND_NOT_CONFIGURED");
  synchronized(session(req.getSession())){
   Plan p=storedPlan(req);
   return p!=null&&p.pending?commandResponse(p):null;
  }
 }
 private ResponseEntity<?> savePreview(HttpServletRequest req,String vehicle,Routing.Route route,List<VehicleNavigationAdapter.Stop> stops,long proofExpiresAt)throws TeslaIntegration.Failure {
  synchronized(session(req.getSession())){
   var pending=pendingPreview(req);
   if(pending!=null)return pending;
   if(!vehicle.equals(integration.selected(session(req.getSession()))))throw new TeslaIntegration.Failure("PLAN_EXPIRED");
   if(proofExpiresAt<=System.currentTimeMillis())throw new TeslaIntegration.Failure("TICKET_EXPIRED");
   Plan p=new Plan(vehicle,stops,proofExpiresAt);
   req.getSession().setAttribute("tesla_plan",p);
   return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(Map.of("planId",p.id,"route",route,"stops",p.stops,
    "mode","SINGLE_DESTINATION","multiStopStatus","UNSUPPORTED","status",p.status,"roadVerified",true,
    "commandStatus","COMMAND_NOT_SENT","expiresInSeconds",(p.expires-System.currentTimeMillis()+999)/1000));
  }
 }
 private ResponseEntity<?> commandResponse(Plan p){
  return ResponseEntity.ok().cacheControl(CacheControl.noStore()).body(commandOutcome(p));
 }
 private Map<String,Object> commandOutcome(Plan p){
  Map<String,Object> body=new LinkedHashMap<>();
  body.put("planId",p.id);
  body.put("status",p.status);
  body.put("order",p.attempted);
  body.put("destination",p.stops.get(p.attempted-1).name());
  body.put("vehicleStatus",p.vehicleStatus);
  body.put("requiresVehicleCheck",p.pending);
  body.put("automaticallyVerified","VEHICLE_DATA".equals(p.confirmationSource));
  body.put("confirmationSource",p.confirmationSource);
  body.put("navigationStatus",p.vehicleStatus==VehicleStatus.VEHICLE_CONFIRMED?"NAVIGATION_CONFIRMED":"NAVIGATION_NOT_CONFIRMED");
  body.put("commandStatus",switch(p.status){
   case NOT_SENT->"COMMAND_NOT_SENT";
   case SENDING->"COMMAND_SENDING";
   case API_ACCEPTED->"COMMAND_API_ACCEPTED";
   case API_FAILED->p.error!=null&&Set.of("COMMAND_TIMEOUT","COMMAND_RESULT_UNKNOWN").contains(p.error)?"COMMAND_RESULT_UNKNOWN":"COMMAND_FAILED";
  });
  if(p.baseline==TeslaIntegration.DestinationBaseline.MATCHED)body.put("destinationAlreadyActive",true);
  if(p.error!=null)body.put("error",p.error);
  return body;
 }
 @PostMapping("/navigation/send") public ResponseEntity<?> send(HttpServletRequest req,@RequestBody SendRequest input)throws TeslaIntegration.Failure {
  verify(req);
  var owner=session(req.getSession());
  synchronized(owner){
   Plan p=storedPlan(req);
   if(p==null||!p.id.equals(input.planId())||p.expires<=System.currentTimeMillis()||!p.vehicle.equals(integration.selected(owner)))
    throw new TeslaIntegration.Failure("PLAN_EXPIRED");
   if(p.status!=CommandStatus.NOT_SENT)throw new TeslaIntegration.Failure("DUPLICATE_OR_UNCONFIRMED_COMMAND");
   if(!input.replaceDestination())throw new TeslaIntegration.Failure(p.stops.size()>1?"MULTI_STOP_UNSUPPORTED":"DESTINATION_REPLACEMENT_NOT_CONFIRMED");
   if(input.order()<1||input.order()>p.stops.size())throw new TeslaIntegration.Failure("INVALID_DESTINATION");
   p.attempted=input.order();
   p.status=CommandStatus.SENDING;
   try{
    var stop=p.stops.get(input.order()-1);
    p.baseline=integration.destinationBaseline(owner,p.vehicle,stop);
    String outcome=integration.sendDestination(owner,stop,p.expires);
    p.status="REQUEST_ACCEPTED".equals(outcome)?CommandStatus.API_ACCEPTED:CommandStatus.API_FAILED;
    p.pending=!"FAILED".equals(outcome);
    if(p.status==CommandStatus.API_FAILED)p.error=p.pending?"COMMAND_RESULT_UNKNOWN":"COMMAND_REJECTED";
    else p.acceptedAt=System.currentTimeMillis();
   }catch(TeslaIntegration.Failure e){
    p.status=CommandStatus.API_FAILED;
    p.error=e.code;
    p.pending=Set.of("COMMAND_TIMEOUT","COMMAND_RESULT_UNKNOWN").contains(e.code);
   }
   return commandResponse(p);
  }
 }
 @PostMapping("/navigation/confirm") public ResponseEntity<?> confirm(HttpServletRequest req,@RequestBody ConfirmRequest input)throws TeslaIntegration.Failure {
  verify(req);
  synchronized(session(req.getSession())){
   Plan p=storedPlan(req);
   if(p==null||!p.id.equals(input.planId())||input.order()!=p.attempted||!p.pending)
    throw new TeslaIntegration.Failure("NO_PENDING_COMMAND");
   p.pending=false;
   if(input.matched()&&p.baseline!=TeslaIntegration.DestinationBaseline.MATCHED){
    p.vehicleStatus=VehicleStatus.VEHICLE_CONFIRMED;p.confirmationSource="USER_REPORTED";
   }
   return commandResponse(p);
  }
 }
 @ExceptionHandler({IllegalArgumentException.class,org.springframework.http.converter.HttpMessageNotReadableException.class}) public ResponseEntity<?> badRequest(Exception e){return ResponseEntity.badRequest().cacheControl(CacheControl.noStore()).body(Map.of("error","INVALID_REQUEST"));}
 @ExceptionHandler(Routing.RoutingFailure.class) public ResponseEntity<?> routingFailure(Routing.RoutingFailure e){return ResponseEntity.badRequest().cacheControl(CacheControl.noStore()).body(Map.of("error",e.code));}
 @ExceptionHandler(TeslaIntegration.Failure.class) public ResponseEntity<Map<String,String>> failure(TeslaIntegration.Failure e){return ResponseEntity.status(e.code.equals("INVALID_CSRF")?403:e.code.equals("HTTPS_REQUIRED")?403:e.code.equals("NOT_CONFIGURED")?503:400).cacheControl(CacheControl.noStore()).header("Referrer-Policy","no-referrer").body(Map.of("error",e.code));}
}
