// joins the bench's router, asks this computer for a page, and serves one itself
#include <WiFi.h>
#include <HTTPClient.h>
#include <WebServer.h>
WebServer server(80);
void setup() {
  Serial.begin(115200);
  int n = WiFi.scanNetworks(); for (int i = 0; i < n; i++) Serial.printf("sees %s on %d\n", WiFi.SSID(i).c_str(), WiFi.channel(i));
  WiFi.begin("bench", "password1"); while (WiFi.status() != WL_CONNECTED) delay(50);
  Serial.printf("joined as %s\n", WiFi.localIP().toString().c_str());
  server.on("/", [] { server.send(200, "text/plain", "hello from " + WiFi.localIP().toString()); }); server.begin();
}
void loop() {
  server.handleClient();
  if (Serial.available()) {
    String url = Serial.readStringUntil('\n'); HTTPClient http; http.begin(url); int code = http.GET();
    Serial.printf("got %d %s\n", code, code > 0 ? http.getString().c_str() : "");
  }
}
