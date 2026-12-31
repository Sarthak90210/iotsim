// the Stepper library with the usual ULN2003 pin order
#include <Stepper.h>
Stepper motor(2048, 25, 27, 26, 14);
void setup() { Serial.begin(115200); Serial.println("ready"); }
void loop() {
  if (!Serial.available()) return;
  char c = Serial.read();
  if (c == 'a') { motor.setSpeed(12); motor.step(512); Serial.println("done a"); }
  if (c == 'b') { motor.setSpeed(12); motor.step(-1024); Serial.println("done b"); }
  if (c == 'c') { motor.setSpeed(60); motor.step(1024); Serial.println("done c"); }
}
