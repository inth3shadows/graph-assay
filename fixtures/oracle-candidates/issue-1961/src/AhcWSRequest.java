import play.libs.ws.ahc.StandaloneAhcWSRequest;
import java.util.Map;
public class AhcWSRequest {
  private StandaloneAhcWSRequest request;
  public Map<String,String> getHeaders() { return request.getHeaders(); }
  public Map<String,String> getHeadersParam(StandaloneAhcWSRequest request) { return request.getHeaders(); }
}
