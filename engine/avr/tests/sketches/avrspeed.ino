#include <Wire.h>
void setup(){Serial.begin(115200);pinMode(13,OUTPUT);analogWrite(6,90);}
volatile float x=1.1;long n;
void loop(){digitalWrite(13,!digitalRead(13));for(int i=0;i<200;i++)x=x*1.0001f+0.3f;n++;if(n%500==0)Serial.println(n);delay(1);}
