// JASMN body v11 = v9 + SIMPLIFIED Phase 3B SAFETY: STOP and a lost connection switch ALL PCA9685 channels OFF. No lock, no unlock. Search for "Phase 3B".
// JASMN body v9 (head moves UP/DOWN: 100 = down, 130 = straight, 170 = up): personality + MANUAL control, set up for the robot WITHOUT the base servo and with protective limits
// for the remaining 9IMOD neck servo. Set HAS_BASE to true again once a working base servo is back.
// The website now tells the robot its MOOD, what it is DOING (listening, hearing you, thinking, talking)
// and where you TOUCH the screen. The robot reacts on its own, like a small child:
// it perks up when you talk, looks where you tap, gets bored, startles, gets sleepy.
//
// ESP32 + PCA9685 + 4 servos, controlled over MQTT (EMQX Cloud Serverless)
// Libraries: Adafruit PWM Servo Driver Library, PubSubClient (Nick O'Leary)

#include <Wire.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <Adafruit_PWMServoDriver.h>
#include <math.h>

// ================== FILL THESE IN ==================
const char* WIFI_SSID = "HUAWEI-2.4G-skC7";        // must be a 2.4 GHz network
const char* WIFI_PASS = "whf6fsR4";
const char* MQTT_PASS = "yrc863sd9o5f-86fr@%)ed@)P^R2-TG+}&wg2";   // password of the jasmn-robot user
// ===================================================

const char* MQTT_HOST  = "na2a3718.ala.eu-central-1.emqxsl.com";
const int   MQTT_PORT  = 8883;
const char* MQTT_USER  = "jasmn-robot";
const char* MQTT_TOPIC = "jasmn/commands/7d9c2f81a64b3e90c51a8f62d4b7e103";
// Phase 3B safety topics (they need NEW broker permissions, see the report)
const char* SAFE_CTL    = "jasmn/safety/7d9c2f81a64b3e90c51a8f62d4b7e103/ctl";      // phone -> robot:  S:<id> stop, H heartbeat
const char* SAFE_STATUS = "jasmn/safety/7d9c2f81a64b3e90c51a8f62d4b7e103/status";   // robot -> phone:  status about once a second

// ---- PCA9685 channels (change if your plugs differ) ----
const int CH_RIGHT_ARM = 0;
const int CH_LEFT_ARM  = 1;
const int CH_NECK      = 2;
const int CH_BASE      = 3;

// Arm direction. In the code and on the website, 10 = hands DOWN and 150 = hands UP.
// On this robot the servos are mounted so that a high physical angle is "down", so both arms are flipped here.
// If one arm still goes the wrong way, switch just that flag (true <-> false).
const bool RIGHT_ARM_MIRRORED = true;
const bool LEFT_ARM_MIRRORED  = false;

// No base servo connected right now. While this is false, channel 3 gets NO pulses at all.
const bool HAS_BASE = false;

// ---- Neck safety (the remaining 9IMOD) ----
// The neck channel gets no pulse during the first NECK_BOOT_DELAY ms after a restart; after that it follows the normal movement code.
// Serial Monitor: 'neck off' cuts the signal at any time, 'neck on' restores it, 'status' prints the state.
const bool     NECK_ENABLED    = true;    // false = channel 2 NEVER gets a pulse (use this while testing the servo by hand)
const uint32_t NECK_BOOT_DELAY = 4000;
bool neckForcedOff = false;

// ---- Phase 3B (simplified): STOP / connection-loss state ----
bool outputsOff = false;                     // true after STOP or a lost connection: every PCA9685 channel is OFF and nothing is written
bool statusDue = false;                      // publish a status soon (never publish inside the MQTT callback)
void stopOutputs(const char* why);
void resumeOutputs();
void safetyCheck(uint32_t now);

// ---- Pulse range per servo, in PCA9685 ticks (4096 ticks = 20 ms at 50 Hz) ----
// Arms (MG90S): the usual full span, about 0.54 to 2.49 ms.
// Neck and base (9IMOD): a deliberately SAFE span of 1.0 to 2.0 ms (205 to 410 ticks) until you have run
// 'range' in the diagnostic sketch and know where that servo really starts to hum. Do not widen it before that.
//                  rarm larm neck base
// Neck (270 degrees): 0.5 to 2.5 ms = 102 to 512 ticks. If your servo hums at the ends, change it live with
// the Serial Monitor command  neckpulse <min> <max>  (see handleSpecial) and then put the final numbers here.
int pulseMin[4] = {  110, 110, 102, 205 };
int pulseMax[4] = {  510, 510, 512, 410 };

// ---- Safe limits (degrees) ----
const int ARM_MIN = 5,  ARM_MAX = 175;
// NECK: the 9IMOD is a 270 degree servo, so the neck works in REAL degrees (0 to 270).
// The cardboard mechanism makes the head go UP and DOWN: 100 = looks down, 130 = straight, 170 = looks up. If the servo hums at an end, bring these in.
const float NECK_SPAN = 270.0f;
const int NECK_MIN = 100, NECK_MAX = 170;
const int BASE_MIN = 25, BASE_MAX = 155;

// ---- Gesture sizes (easy to tweak) ----
const int ARM_REST  = 10;
const int ARM_UP    = 150;
const int NECK_C    = 130;                    // head straight ahead (real degrees)
const int BASE_C    = 90;
const int LOOK_UP_DEG   = 35;     // look_up: 130 -> 165   (limit is 170)
const int LOOK_DOWN_DEG = 25;     // look_down: 130 -> 105 (limit is 100)
const int NOD_DEG       = 22;     // how far the head dips when it nods "yes"
const int TURN_DEG  = 50;         // body turn (needs the base servo)
const float BREATH_DEG = 2.0;     // size of the idle "breathing" sway in the arms

// ---- Touch following ----
const int TOUCH_DEG = 30;         // how far the head follows a touch on the screen (up / down)
const int TOUCH_DIR = 1;          // change to -1 if the head goes the wrong way: touching the top of the screen should look UP

// ================= motion engine =================
enum { A_RARM = 0, A_LARM = 1, A_NECK = 2, A_BASE = 3, NUM_AX = 4 };
const int CH[NUM_AX]   = { CH_RIGHT_ARM, CH_LEFT_ARM, CH_NECK, CH_BASE };
const int MINA[NUM_AX] = { ARM_MIN, ARM_MIN, NECK_MIN, BASE_MIN };
const int MAXA[NUM_AX] = { ARM_MAX, ARM_MAX, NECK_MAX, BASE_MAX };
const int REST[NUM_AX] = { ARM_REST, ARM_REST, NECK_C, BASE_C };

Adafruit_PWMServoDriver pwm = Adafruit_PWMServoDriver(0x40);
WiFiClientSecure secureClient;
PubSubClient mqtt(secureClient);

struct Axis { float cur, from, to; uint32_t t0; uint16_t dur; };
Axis ax[NUM_AX];
int lastPulse[NUM_AX];

float easeInOut(float p) { return 0.5f - 0.5f * cosf(3.14159265f * p); }
int clampAxis(int i, int a) { return constrain(a, MINA[i], MAXA[i]); }

void moveAxis(int i, int target, int dur) {
  ax[i].from = ax[i].cur;
  ax[i].to = (float)clampAxis(i, target);
  ax[i].t0 = millis();
  ax[i].dur = (uint16_t)max(dur, 1);
}

bool neckAllowed() { return NECK_ENABLED && !neckForcedOff && millis() >= NECK_BOOT_DELAY; }

void cutNeck() {                            // channel fully OFF = no signal; sent only once
  if (lastPulse[A_NECK] != 0) { pwm.setPWM(CH_NECK, 0, 4096); lastPulse[A_NECK] = 0; }
}

void writeAxis(int i, float logical) {
  if (i == A_BASE && !HAS_BASE) return;     // no servo there: send nothing
  if (outputsOff) return;                   // Phase 3B: after STOP / connection loss every channel is OFF and nothing is written
  if (i == A_NECK && !neckAllowed()) { cutNeck(); return; }
  float phys = logical;
  if (i == A_RARM && RIGHT_ARM_MIRRORED) phys = 180.0f - logical;
  if (i == A_LARM && LEFT_ARM_MIRRORED) phys = 180.0f - logical;
  float span = (i == A_NECK) ? NECK_SPAN : 180.0f;       // neck = 270 degree servo
  phys = constrain(phys, 0.0f, span);
  int pulse = (int)(pulseMin[i] + (pulseMax[i] - pulseMin[i]) * phys / span + 0.5f);
  if (i == A_NECK && lastPulse[i] > 0 && abs(pulse - lastPulse[i]) < 2) return;   // digital servo: ignore 1-tick changes (they make it buzz)
  if (pulse != lastPulse[i]) {
    lastPulse[i] = pulse;
    pwm.setPWM(CH[i], 0, pulse);
  }
}

void freezeAxes() {                  // stop every servo exactly where it is
  for (int i = 0; i < NUM_AX; i++) {
    ax[i].from = ax[i].to = ax[i].cur;
    ax[i].t0 = millis(); ax[i].dur = 1;
  }
}

bool manualMode = false;             // true while the website's sliders page is open
int pendingPos[NUM_AX];
uint8_t pendingMask = 0;

// ================= personality =================
// Every mood on the website maps to one of these "temperaments".
// speed: <1 faster, >1 slower.  amp: size of small movements.  idle: >1 = does things less often.
// armRest/neckOff: resting posture.  breath/rate: breathing size and speed.  tremor: trembling (degrees).
enum { E_GLANCE, E_AROUND, E_SHIFT, E_FIDGET, E_HUH, E_BOUNCE, E_SWAY, E_NODOFF, E_PEEK, E_GRUMP, NUM_E };
enum { T_CALM, T_HAPPY, T_CURIOUS, T_SLEEPY, T_SLEEP, T_SCARED, T_ANGRY, T_SHY, T_SAD, NUM_T };

struct Temper {
  float speed, amp, idle;
  int armRest, neckOff;
  float breath, rate, tremor;
  uint8_t w[NUM_E];         // how likely each idle behavior is
};

const Temper TEMPER[NUM_T] = {
  //            speed  amp   idle  arm  neck  breath rate tremor   glance around shift fidget huh bounce sway nodoff peek grump
  /* calm   */ { 1.00f, 1.0f, 1.0f, 10,   0, 1.0f, 1.0f, 0.0f, { 40, 20, 15, 15, 10,  0,  0,  0,  0,  0 } },
  /* happy  */ { 0.75f, 1.25f, 0.6f, 16,   0, 1.4f, 1.2f, 0.0f, { 20, 10,  5, 10,  0, 30, 25,  0,  0,  0 } },
  /* curious*/ { 0.90f, 1.1f, 0.7f, 12,   0, 1.0f, 1.0f, 0.0f, { 25, 35, 10, 10, 20,  0,  0,  0,  0,  0 } },
  /* sleepy */ { 1.60f, 0.6f, 1.8f,  6,   0, 0.8f, 0.7f, 0.0f, { 15,  0, 25, 15,  0,  0,  0, 45,  0,  0 } },
  /* asleep */ { 2.00f, 0.0f, 99.f,  5,   0, 1.6f, 0.5f, 0.0f, {  0,  0,  0,  0,  0,  0,  0,  0,  0,  0 } },
  /* scared */ { 0.55f, 0.7f, 0.5f, 35,   0, 0.6f, 2.5f, 1.4f, { 40,  0,  0, 20, 40,  0,  0,  0,  0,  0 } },
  /* angry  */ { 0.70f, 0.9f, 0.8f, 25,   0, 0.8f, 1.3f, 0.0f, { 20,  0,  0, 30,  0,  0,  0,  0,  0, 50 } },
  /* shy    */ { 1.20f, 0.7f, 1.0f,  8, -20, 0.9f, 1.2f, 0.4f, { 20,  0,  0, 30,  0,  0,  0,  0, 50,  0 } },
  /* sad    */ { 1.50f, 0.7f, 1.4f,  6,  -8, 0.8f, 0.8f, 0.0f, { 20,  0, 30, 20,  0,  0,  0, 30,  0,  0 } },
};

enum { S_IDLE, S_LISTEN, S_HEAR, S_THINK, S_TALK };

int tIdx = T_CALM;
String curMood = "neutral";
int state = S_IDLE;

// A macro instead of a function returning "const Temper&": the Arduino IDE auto-generates
// function prototypes at the top of the file, before struct Temper exists, which caused
// the error "'Temper' does not name a type".
#define T() (TEMPER[tIdx])
int armRest() { int p = (state == S_LISTEN) ? 6 : (state == S_HEAR ? 12 : 0); return T().armRest + p; }
int neckC()   { return NECK_C + T().neckOff; }
int amp(int deg) { return (int)(deg * T().amp + 0.5f); }
int jit(int d) { return (int)(d * (float)random(85, 116) / 100.0f * T().speed); }

int temperFor(const String& m) {
  if (m == "happy" || m == "lovable" || m == "proud") return T_HAPPY;
  if (m == "curious" || m == "confused" || m == "thinking" || m == "dizzy") return T_CURIOUS;
  if (m == "sleepy") return T_SLEEPY;
  if (m == "sleeping" || m == "dead") return T_SLEEP;
  if (m == "scared" || m == "shocked" || m == "surprised" || m == "electric" || m == "cold") return T_SCARED;
  if (m == "angry" || m == "badass") return T_ANGRY;
  if (m == "shy") return T_SHY;
  if (m == "crying" || m == "disappointed" || m == "sympathy") return T_SAD;
  return T_CALM;
}

// ================= sequences =================
const int KEEP = -1;                 // "leave this axis alone"
struct Step { int16_t t[NUM_AX]; uint16_t dur; uint16_t hold; };
const int MAX_STEPS = 64;
Step seq[MAX_STEPS];
int seqLen = 0, seqIdx = 0;
bool seqActive = false;
bool seqIsIdle = false;              // true = a small automatic gesture; false = an explicit action from the website
uint32_t seqNextAt = 0;

bool idleEnabled = true;
uint32_t nextIdleAt = 0;
uint32_t lastInteract = 0, lastAttention = 0;
bool postureDirty = false;
bool touchActive = false;
uint32_t touchUntil = 0;
float breathAmp = 0.0f, tremAmp = 0.0f, breathPhase = 0.0f, tremPhase = 0.0f;

void beginSeq(bool idle) { seqLen = 0; seqIdx = 0; seqActive = false; seqIsIdle = idle; }

void addStep(int r, int l, int n, int b, int dur, int hold) {
  if (seqLen >= MAX_STEPS) return;
  Step& s = seq[seqLen++];
  s.t[A_RARM] = r; s.t[A_LARM] = l; s.t[A_NECK] = n; s.t[A_BASE] = b;
  s.dur = (uint16_t)max(dur, 1); s.hold = (uint16_t)max(hold, 0);
}

void startSeq() { seqIdx = 0; seqActive = seqLen > 0; seqNextAt = millis(); }

// How long to wait before the next automatic gesture, depending on what the robot is doing
uint32_t gapAfter(bool wasIdleSeq) {
  switch (state) {
    case S_TALK:   return (uint32_t)random(500, 1500);
    case S_LISTEN: return (uint32_t)random(1800, 3800);
    case S_THINK:  return (uint32_t)random(900, 2200);
    case S_HEAR:   return (uint32_t)random(1400, 3000);
    default:
      if (wasIdleSeq) return (uint32_t)(random(2500, 7000) * T().idle);
      return (uint32_t)random(3500, 6500);
  }
}

void runSequence(uint32_t now) {
  if (!seqActive || now < seqNextAt) return;
  if (seqIdx < seqLen) {
    const Step& s = seq[seqIdx++];
    for (int i = 0; i < NUM_AX; i++) if (s.t[i] != KEEP) moveAxis(i, s.t[i], s.dur);
    seqNextAt = now + s.dur + s.hold;
  } else {
    seqActive = false;
    nextIdleAt = now + gapAfter(seqIsIdle);
  }
}

bool explicitRunning() { return seqActive && !seqIsIdle; }

void applyPosture(int dur) {
  if (seqActive) return;
  moveAxis(A_RARM, armRest(), dur);
  moveAxis(A_LARM, armRest(), dur);
}

// ================= explicit actions (names come from the website) =================
void actLookUp()     { beginSeq(false); addStep(KEEP, KEEP, NECK_C + LOOK_UP_DEG, KEEP, jit(600), 0); startSeq(); }
void actLookDown()   { beginSeq(false); addStep(KEEP, KEEP, NECK_C - LOOK_DOWN_DEG, KEEP, jit(600), 0); startSeq(); }
void actLookCenter() { beginSeq(false); addStep(KEEP, KEEP, NECK_C, BASE_C, jit(700), 0); startSeq(); }

// Body turns (the head can only go up and down now, so only the base moves; nothing happens without a base servo)
void actTurnLeft() {
  beginSeq(false);
  addStep(KEEP, KEEP, KEEP, BASE_C - TURN_DEG, jit(900), 0);
  startSeq();
}
void actTurnRight() {
  beginSeq(false);
  addStep(KEEP, KEEP, KEEP, BASE_C + TURN_DEG, jit(900), 0);
  startSeq();
}

// "Yes": the head dips down and comes back up, twice
void actNod() {
  beginSeq(false);
  int d = NOD_DEG;
  addStep(KEEP, KEEP, NECK_C - d, KEEP, jit(280), 0);
  addStep(KEEP, KEEP, NECK_C + 6, KEEP, jit(260), 0);
  addStep(KEEP, KEEP, NECK_C - d * 8 / 10, KEEP, jit(260), 0);
  addStep(KEEP, KEEP, NECK_C + 4, KEEP, jit(240), 0);
  addStep(KEEP, KEEP, neckC(), KEEP, jit(380), 0);
  startSeq();
}

void actWave() {
  beginSeq(false);
  addStep(ARM_UP, KEEP, NECK_C + 8, KEEP, jit(750), 0);          // lifts the head a little while greeting
  int swings = (int)random(3, 6);
  for (int i = 0; i < swings; i++) {
    addStep(ARM_UP - 35, KEEP, KEEP, KEEP, jit(260), 0);
    addStep(ARM_UP, KEEP, KEEP, KEEP, jit(260), 0);
  }
  addStep(armRest(), KEEP, neckC(), KEEP, jit(850), 0);
  startSeq();
}

void actRaiseArms() { beginSeq(false); addStep(ARM_UP, ARM_UP, KEEP, KEEP, jit(800), 0); startSeq(); }
void actLowerArms() { beginSeq(false); addStep(armRest(), armRest(), KEEP, KEEP, jit(900), 0); startSeq(); }

void actShrug() {
  beginSeq(false);
  addStep(55, 55, KEEP, KEEP, jit(380), jit(300));
  addStep(armRest(), armRest(), KEEP, KEEP, jit(500), 0);
  startSeq();
}

void actFlap() {
  beginSeq(false);
  int n = (int)random(3, 5);
  for (int i = 0; i < n; i++) {
    addStep(100, 100, KEEP, KEEP, jit(230), 0);
    addStep(armRest(), armRest(), KEEP, KEEP, jit(230), 0);
  }
  startSeq();
}

bool startAction(const String& name) {
  if (name == "none") return true;
  else if (name == "look_up")     actLookUp();
  else if (name == "look_down")   actLookDown();
  else if (name == "look_center") actLookCenter();
  else if (name == "nod")         actNod();
  else if (name == "turn_left")   actTurnLeft();
  else if (name == "turn_right")  actTurnRight();
  else if (name == "wave")        actWave();
  else if (name == "raise_arms")  actRaiseArms();
  else if (name == "lower_arms")  actLowerArms();
  else if (name == "shrug")       actShrug();
  else if (name == "flap")        actFlap();
  else { Serial.print("Ignored unknown action: "); Serial.println(name); return false; }
  lastInteract = millis();
  Serial.print("Action: "); Serial.println(name);
  return true;
}

// ================= small automatic behaviors =================
void evGlance() {                      // a small look up or down
  int d = amp((int)random(6, 17)); if (random(2)) d = -d;
  addStep(KEEP, KEEP, neckC() + d, KEEP, jit((int)random(450, 850)), (int)random(300, 1200));
  if (random(100) < 60) addStep(KEEP, KEEP, neckC(), KEEP, jit((int)random(600, 1000)), 0);
}
void evAround() {                      // looks up (or down) at something, then the other way, then back
  int d = amp((int)random(12, 24)); int sgn = random(2) ? 1 : -1;
  addStep(KEEP, KEEP, neckC() + sgn * d, KEEP, jit(700), (int)random(500, 1100));
  addStep(KEEP, KEEP, neckC() - sgn * d * 6 / 10, KEEP, jit(800), (int)random(300, 700));
  addStep(KEEP, KEEP, neckC(), KEEP, jit(800), 0);
}
void evShift() {
  int d = amp((int)random(5, 14)); if (random(2)) d = -d;
  addStep(KEEP, KEEP, neckC() + d * 2, KEEP, jit(450), 0);
  addStep(KEEP, KEEP, KEEP, BASE_C + d, jit(1100), (int)random(600, 1500));
  addStep(KEEP, KEEP, neckC(), BASE_C, jit(1200), 0);
}
void evFidget() {
  bool left = random(2);
  int up = armRest() + amp((int)random(6, 16));
  addStep(left ? KEEP : up, left ? up : KEEP, KEEP, KEEP, jit(650), (int)random(200, 500));
  addStep(left ? KEEP : armRest(), left ? armRest() : KEEP, KEEP, KEEP, jit(800), 0);
}
void evHuh() {                         // "huh?": the head lifts, waits, then settles
  int d = amp(16);
  addStep(KEEP, KEEP, neckC() + d, KEEP, jit(350), 450);
  addStep(KEEP, KEEP, neckC() - d / 3, KEEP, jit(450), 150);
  addStep(KEEP, KEEP, neckC(), KEEP, jit(600), 0);
}
void evBounce() {                      // happy little hops with the arms
  int up = armRest() + amp(35);
  for (int i = 0; i < 2; i++) {
    addStep(up, up, KEEP, KEEP, jit(200), 0);
    addStep(armRest(), armRest(), KEEP, KEEP, jit(240), 0);
  }
}
void evSway() {                        // happy slow sway side to side
  int d = amp(14);
  addStep(KEEP, KEEP, KEEP, BASE_C + d, jit(1100), 0);
  addStep(KEEP, KEEP, KEEP, BASE_C - d, jit(1400), 0);
  addStep(KEEP, KEEP, KEEP, BASE_C, jit(1100), 0);
}
void evNodOff() {                      // sleepy: the head slowly drops, then jerks back up awake
  addStep(KEEP, KEEP, neckC() - amp(22), KEEP, jit(1800), 200);
  addStep(KEEP, KEEP, neckC(), KEEP, 220, 400);
}
void evPeek() {                        // shy: turned away, peeks back, hides again
  addStep(KEEP, KEEP, NECK_C, KEEP, jit(350), jit(500));
  addStep(KEEP, KEEP, neckC(), KEEP, jit(600), 0);
}
void evGrump() {                       // angry: the head drops into a glare, holds, then lifts back
  int d = amp(16);
  addStep(KEEP, KEEP, neckC() - d, KEEP, jit(160), 700);
  addStep(KEEP, KEEP, neckC(), KEEP, jit(500), 0);
}

int pickEvent() {
  int sum = 0;
  for (int i = 0; i < NUM_E; i++) sum += T().w[i];
  if (sum <= 0) return -1;
  int r = (int)random(sum);
  for (int i = 0; i < NUM_E; i++) {
    if (r < T().w[i]) return i;
    r -= T().w[i];
  }
  return -1;
}

void runEvent(int e) {
  beginSeq(true);
  switch (e) {
    case E_GLANCE: evGlance(); break;
    case E_AROUND: evAround(); break;
    case E_SHIFT:  evShift();  break;
    case E_FIDGET: evFidget(); break;
    case E_HUH:    evHuh();    break;
    case E_BOUNCE: evBounce(); break;
    case E_SWAY:   evSway();   break;
    case E_NODOFF: evNodOff(); break;
    case E_PEEK:   evPeek();   break;
    case E_GRUMP:  evGrump();  break;
    default: break;
  }
  startSeq();
}

// ---- behaviors tied to what the robot is doing ----
void evTalk() {                        // moves a little while it speaks
  beginSeq(true);
  int r = (int)random(100);
  if (r < 45) {                        // head emphasis: a little dip or lift
    int d = amp((int)random(5, 12)); if (random(2)) d = -d;
    addStep(KEEP, KEEP, neckC() + d, KEEP, jit((int)random(260, 420)), (int)random(120, 500));
    addStep(KEEP, KEEP, neckC(), KEEP, jit((int)random(400, 700)), 0);
  } else if (r < 80) {                 // one arm emphasis
    bool left = random(2);
    int up = armRest() + amp((int)random(15, 40));
    addStep(left ? KEEP : up, left ? up : KEEP, KEEP, KEEP, jit(300), (int)random(100, 350));
    addStep(left ? KEEP : armRest(), left ? armRest() : KEEP, KEEP, KEEP, jit(450), 0);
  } else {                             // both arms, "explaining"
    int up = armRest() + amp((int)random(12, 30));
    addStep(up, up, neckC() + amp((int)random(-6, 7)), KEEP, jit(350), (int)random(100, 300));
    addStep(armRest(), armRest(), neckC(), KEEP, jit(500), 0);
  }
  startSeq();
}

void evListen() {                      // attentive: the head lifts a little while it listens
  beginSeq(true);
  int d = amp((int)random(7, 14));
  addStep(KEEP, KEEP, neckC() + d, KEEP, jit(600), (int)random(1200, 2200));
  addStep(KEEP, KEEP, neckC(), KEEP, jit(700), 0);
  startSeq();
}

void evHearTwitch() {                  // tiny movements while you speak
  beginSeq(true);
  int d = amp((int)random(3, 6)); if (random(2)) d = -d;
  addStep(KEEP, KEEP, neckC() + d, KEEP, jit(300), (int)random(200, 600));
  addStep(KEEP, KEEP, neckC(), KEEP, jit(400), 0);
  startSeq();
}

void evThink() {                       // looks up (or down) while it thinks
  beginSeq(true);
  static int side = 1;
  side = -side;
  int d = amp((int)random(12, 24));
  addStep(KEEP, KEEP, neckC() + side * d, KEEP, jit(700), (int)random(900, 1500));
  if (random(100) < 50) {
    int up = armRest() + amp(10);
    bool left = random(2);
    addStep(left ? KEEP : up, left ? up : KEEP, KEEP, KEEP, jit(500), (int)random(200, 500));
    addStep(left ? KEEP : armRest(), left ? armRest() : KEEP, KEEP, KEEP, jit(600), 0);
  }
  startSeq();
}

// Bored for a while? It looks for you and waves a little.
bool tryAttention(uint32_t now) {
  if (tIdx != T_CALM && tIdx != T_HAPPY && tIdx != T_CURIOUS) return false;
  if (now - lastInteract < 20000 || now - lastAttention < 45000) return false;
  lastAttention = now;
  beginSeq(true);
  addStep(armRest() + 45, KEEP, neckC(), KEEP, jit(500), 0);
  for (int i = 0; i < 2; i++) {
    addStep(armRest() + 20, KEEP, KEEP, KEEP, jit(240), 0);
    addStep(armRest() + 45, KEEP, KEEP, KEEP, jit(240), 0);
  }
  addStep(armRest(), KEEP, KEEP, KEEP, jit(600), 0);
  startSeq();
  return true;
}

// ================= reactions to moods =================
void reactStartle(float k) {
  beginSeq(true);
  int up = armRest() + (int)(50 * k);
  int d = (int)(14 * k);                                  // surprise: the head jerks UP
  addStep(up, up, NECK_C + d, KEEP, 140, 120);
  addStep(armRest(), armRest(), neckC(), KEEP, jit(700), 0);
  startSeq();
}
void reactBounce() {
  beginSeq(true);
  evBounce();
  addStep(KEEP, KEEP, neckC() + 10, KEEP, jit(250), 0);
  addStep(KEEP, KEEP, neckC() - 10, KEEP, jit(250), 0);
  addStep(KEEP, KEEP, neckC(), KEEP, jit(300), 0);
  startSeq();
}
void reactTilt() {                     // curious: the head lifts and waits
  beginSeq(true);
  int d = 16;
  addStep(KEEP, KEEP, neckC() + d, KEEP, jit(500), 1200);
  addStep(KEEP, KEEP, neckC(), KEEP, jit(700), 0);
  startSeq();
}
void reactWake() {                     // stretch after waking up
  beginSeq(true);
  addStep(armRest() + 50, armRest() + 50, neckC() + 22, KEEP, jit(900), 300);   // stretch: the head tips back
  addStep(KEEP, KEEP, neckC() - 10, KEEP, jit(700), 0);
  addStep(armRest(), armRest(), neckC(), KEEP, jit(800), 0);
  startSeq();
}
void reactGrump() { beginSeq(true); evGrump(); startSeq(); }

// ================= input from the website =================
void onMood(const String& m) {
  if (m == curMood) return;
  int prevT = tIdx;
  curMood = m;
  tIdx = temperFor(m);
  lastInteract = millis();
  postureDirty = true;
  Serial.print("Mood: "); Serial.println(m);
  if (tIdx == T_SLEEP) { touchActive = false; if (!explicitRunning()) seqActive = false; }
  if (explicitRunning()) return;                 // an explicit action is playing; it wins

  bool wasSleepy = (prevT == T_SLEEP || prevT == T_SLEEPY);
  if (m == "surprised" || m == "shocked")      reactStartle(1.0f);
  else if (m == "electric")                    reactStartle(1.4f);
  else if (m == "scared")                      reactStartle(0.7f);
  else if (m == "happy" || m == "lovable" || m == "proud") reactBounce();
  else if (m == "angry")                       reactGrump();
  else if (m == "curious" || m == "confused")  reactTilt();
  else if (wasSleepy && tIdx != T_SLEEP && tIdx != T_SLEEPY) reactWake();
  else applyPosture(tIdx == T_SLEEP || tIdx == T_SLEEPY ? 2500 : 1000);
}

void onState(const String& s) {
  int ns = S_IDLE;
  if (s == "listen") ns = S_LISTEN;
  else if (s == "hear") ns = S_HEAR;
  else if (s == "think") ns = S_THINK;
  else if (s == "talk") ns = S_TALK;
  else if (s != "idle") return;
  if (ns == state) return;
  int prev = state;
  state = ns;
  uint32_t now = millis();
  if (ns != S_IDLE) lastInteract = now;
  postureDirty = true;
  Serial.print("State: "); Serial.println(s);
  if (explicitRunning() || tIdx == T_SLEEP) return;

  if (ns == S_HEAR) {                            // perks up when you start talking
    beginSeq(true);
    addStep(armRest() + 14, armRest() + 14, neckC(), KEEP, jit(220), 120);
    addStep(armRest(), armRest(), KEEP, KEEP, jit(450), 0);
    startSeq();
  } else if (prev == S_TALK || prev == S_THINK) {   // settle back to the front
    beginSeq(true);
    addStep(armRest(), armRest(), neckC(), KEEP, jit(700), 0);
    startSeq();
  } else {
    applyPosture(600);
  }
  nextIdleAt = now + (ns == S_TALK ? 400 : ns == S_THINK ? 500 : ns == S_LISTEN ? 1500 : 2000);
}

void returnFromTouch() {
  beginSeq(true);
  addStep(armRest(), armRest(), neckC(), BASE_C, jit(900), 0);
  startSeq();
}

void onTouch(int x, int y) {
  if (tIdx == T_SLEEP) return;
  uint32_t now = millis();
  bool fresh = !touchActive && (now - lastInteract > 20000);
  lastInteract = now;
  touchActive = true;
  touchUntil = now + 3500;
  if (explicitRunning()) return;
  int nt = NECK_C - TOUCH_DIR * y * TOUCH_DEG / 100;      // touch near the top of the screen = look up
  int nb = BASE_C + TOUCH_DIR * x * 18 / 100;
  if (fresh) {                                   // "oh! someone is here": a little pop, then looks at you
    beginSeq(true);
    addStep(armRest() + amp(25), armRest() + amp(25), nt, nb, 220, 100);
    addStep(armRest(), armRest(), KEEP, KEEP, jit(500), 0);
    startSeq();
  } else {
    seqActive = false;
    moveAxis(A_NECK, nt, 280);
    moveAxis(A_BASE, nb, 700);
  }
}

// ================= director: decides what to do when nothing explicit is playing =================
void directorTick(uint32_t now) {
  if (manualMode || !idleEnabled || seqActive) return;
  if (touchActive) {
    if (now > touchUntil) { touchActive = false; returnFromTouch(); }
    return;
  }
  if (postureDirty) { applyPosture(900); postureDirty = false; }
  if (now < nextIdleAt) return;
  switch (state) {
    case S_TALK:   evTalk(); break;
    case S_LISTEN: evListen(); break;
    case S_HEAR:   evHearTwitch(); break;
    case S_THINK:  evThink(); break;
    default: {
      if (tryAttention(now)) break;
      int e = pickEvent();
      if (e >= 0) runEvent(e); else nextIdleAt = now + 3000;
    }
  }
}

// ================= output =================
void updateServos(uint32_t now) {
  safetyCheck(now);                         // Phase 3B: link and heartbeat are checked before EVERY servo update
  if (outputsOff) return;
  static uint32_t last = 0;
  if (now - last < 15) return;
  uint32_t dt = now - last;
  last = now;

  bool alive = idleEnabled && !manualMode;
  bool wantBreath = alive && (!seqActive || seqIsIdle);
  breathAmp += ((wantBreath ? 1.0f : 0.0f) - breathAmp) * 0.05f;
  tremAmp += ((alive ? T().tremor : 0.0f) - tremAmp) * 0.05f;
  breathPhase = fmodf(breathPhase + dt * 2.0f * 3.14159265f * T().rate / 4800.0f, 6.2831853f);
  tremPhase = fmodf(tremPhase + dt * 0.0565f, 6.2831853f);
  float breath = sinf(breathPhase);
  float trem = sinf(tremPhase);

  for (int i = 0; i < NUM_AX; i++) {
    Axis& a = ax[i];
    uint32_t el = now - a.t0;
    if (el >= a.dur) a.cur = a.to;
    else a.cur = a.from + (a.to - a.from) * easeInOut((float)el / (float)a.dur);

    float out = a.cur;
    if (i == A_RARM || i == A_LARM) out += breathAmp * BREATH_DEG * T().breath * breath + tremAmp * trem;
    // (no tremor on the neck: constant tiny changes make a digital servo buzz and heat up)
    writeAxis(i, out);
  }
}

// The website still thinks the neck is 25..155 with 90 in the middle. Stretch that onto the new real range,
// so the neck slider goes from one end (NECK_MIN) to the other end (NECK_MAX) and its middle (90) is the front (130).
int neckFromWeb(int v) {
  float k = (v >= 90) ? (float)(NECK_MAX - NECK_C) / 65.0f : (float)(NECK_C - NECK_MIN) / 65.0f;   // each side fills its own room
  float r = NECK_C + (v - 90) * k;
  return (int)(r + (r >= 0 ? 0.5f : -0.5f));
}

// ================= manual control =================
// Website lines:  P:n120  (one slider)   Q:<steps>  (a ready-made movement)   X:manual / X:auto / X:stop
// A step is  right,left,neck,base,duration_ms,hold_ms  and "k" means "leave this one alone".
void onSequence(const String& body) {
  beginSeq(false);
  const char* p = body.c_str();
  while (*p && seqLen < MAX_STEPS) {
    int v[6];
    bool ok = true;
    for (int f = 0; f < 6 && ok; f++) {
      if (*p == 'k') { v[f] = KEEP; p++; }
      else if (*p >= '0' && *p <= '9') {
        int n = 0;
        while (*p >= '0' && *p <= '9') { n = n * 10 + (*p - '0'); if (n > 60000) n = 60000; p++; }
        v[f] = n;
      } else ok = false;
      if (ok && f < 5) { if (*p == ',') p++; else ok = false; }
    }
    if (!ok) break;
    for (int f = 0; f < 4; f++) if (v[f] != KEEP) v[f] = constrain(v[f], 0, 180);
    if (v[2] != KEEP) v[2] = neckFromWeb(v[2]);
    addStep(v[0], v[1], v[2], v[3], constrain(v[4], 80, 8000), constrain(v[5], 0, 5000));
    if (*p == ';') p++; else break;
  }
  startSeq();
  Serial.print("Movement: "); Serial.print(seqLen); Serial.println(" steps");
}

void onControl(const String& c) {
  if (c == "stop") { stopOutputs("stop"); return; }   // Phase 3B: X:stop switches every channel off
  if (c == "manual") {
    if (manualMode) return;                      // already manual (this is just the repeat signal)
    manualMode = true; touchActive = false; seqActive = false;
    freezeAxes();
    Serial.println("MANUAL mode ON");
  } else if (c == "auto") {
    if (!manualMode) return;
    manualMode = false;
    lastInteract = millis(); postureDirty = true; nextIdleAt = millis() + 2000;
    returnFromTouch();                           // glide back to the rest pose
    Serial.println("MANUAL mode OFF");
  }
}

void applyPositions() {
  if (!pendingMask) return;
  if (outputsOff) { pendingMask = 0; return; }
  if (manualMode) {
    for (int i = 0; i < NUM_AX; i++) {
      if (pendingMask & (1 << i)) { seqActive = false; moveAxis(i, pendingPos[i], 120); }
    }
  }
  pendingMask = 0;
}

// ================= messages, serial, connections =================
const int QSIZE = 8;
String inbox[QSIZE];
int qHead = 0, qTail = 0;
String touchLine = "";

// ================= Phase 3B (simplified): STOP and connection-loss protection =================
// There is NO lock and NO unlock. STOP (phone button, X:stop, Serial 'stop') and a lost connection do the same simple thing:
// every PCA9685 channel is switched fully OFF at once, so no servo gets a signal (arms and head go limp and may sag).
// The outputs start again by themselves with the next deliberate movement command from the phone (a touch on the face, a slider,
// a ready-made movement) or a typed Serial command. Mood, state and action lines never restart them, so a late reply from the
// AI (or a shout that wakes the face) cannot move a stopped robot.
const uint32_t HB_TIMEOUT   = 4000;       // the phone answers every status; once an answer was seen, none for this long -> STOP
const uint32_t STATUS_EVERY = 1000;       // a fresh status about once a second
String stopWhy = "";
String bootId = "", lastStopId = "";
uint32_t statusSeq = 0, lastStatusAt = 0, lastHbOk = 0;
bool hbSeen = false;                      // a phone heartbeat has arrived since the outputs last came on
bool linkSeen = false;                    // Wi-Fi and the broker were up at least once (nothing to protect before that)

// lastHbOk is stamped inside the MQTT callback and can be NEWER than the caller's 'now': that is age 0, never an unsigned wrap-around.
uint32_t hbAge(uint32_t now) { return (now >= lastHbOk) ? (now - lastHbOk) : 0; }

void publishStatus(uint32_t now) {
  lastStatusAt = now;
  if (!mqtt.connected()) return;
  String j = "{\"b\":\"" + bootId + "\",\"q\":" + String(++statusSeq) + ",\"so\":" + String(outputsOff ? 1 : 0)
           + ",\"why\":\"" + (outputsOff ? stopWhy : String("")) + "\",\"ak\":\"" + lastStopId + "\",\"up\":" + String(now / 1000) + "}";
  mqtt.publish(SAFE_STATUS, j.c_str());
}

void stopOutputs(const char* why) {          // safe to call from the MQTT callback; repeating it is harmless
  bool was = outputsOff;
  for (int c = 0; c < 16; c++) pwm.setPWM(c, 0, 4096);        // EVERY channel fully OFF, right now
  for (int i = 0; i < NUM_AX; i++) lastPulse[i] = 0;          // so the next write after a restart of the outputs is sent in full
  outputsOff = true; hbSeen = false;
  if (!was) stopWhy = why; else if (!strcmp(why, "stop")) stopWhy = why;
  qHead = qTail = 0; pendingMask = 0; touchLine = "";          // nothing queued survives
  seqActive = false; seqLen = 0; seqIdx = 0; touchActive = false; postureDirty = false;
  freezeAxes();
  statusDue = true;
  if (!was) { Serial.print("STOP: all outputs OFF ("); Serial.print(why); Serial.println(")"); }
}

void resumeOutputs() {                       // not an unlock: the normal movement code simply starts writing again
  if (!outputsOff) return;
  outputsOff = false; hbSeen = false;
  freezeAxes();
  nextIdleAt = millis() + 2000; postureDirty = true;
  statusDue = true;
  Serial.println("Outputs ON again");
}

void safetyCheck(uint32_t now) {
  bool up = (WiFi.status() == WL_CONNECTED && mqtt.connected());
  if (up) linkSeen = true;
  if (outputsOff || !linkSeen) return;
  if (!up) stopOutputs(WiFi.status() != WL_CONNECTED ? "wifi lost" : "mqtt lost");
  else if (hbSeen && hbAge(now) > HB_TIMEOUT) stopOutputs("no heartbeat");
}

String cleanId(const String& s) {
  String o;
  for (unsigned int i = 0; i < s.length() && o.length() < 12; i++) {
    char c = s[i];
    if ((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z')) o += c;
  }
  return o;
}

void onSafety(const String& msg) {           // runs inside the MQTT callback: no publishing here, no blocking
  if (msg.startsWith("s:")) { String id = cleanId(msg.substring(2)); if (id.length()) lastStopId = id; stopOutputs("stop"); }
  else if (msg == "h" || msg.startsWith("h:")) { lastHbOk = millis(); hbSeen = true; }
}

void statusTick(uint32_t now) {
  if (statusDue || now - lastStatusAt >= STATUS_EVERY) { statusDue = false; publishStatus(now); }
}

// The website sends lines like "A:wave", "M:happy", "S:talk", "T:-35,10"
void onMessage(char* topic, byte* payload, unsigned int length) {
  bool isSafe = (strcmp(topic, SAFE_CTL) == 0);   // read the topic first: it lives in the library's buffer
  String msg;
  for (unsigned int i = 0; i < length && i < 960; i++) msg += (char)payload[i];
  msg.trim();
  msg.toLowerCase();
  if (isSafe) { onSafety(msg); return; }
  if (msg == "x:stop") { stopOutputs("stop"); return; }   // Phase 3B: immediate, never waits in the queue
  if (outputsOff) {                                        // stopped: only a deliberate movement command brings the outputs back
    if (msg.startsWith("t:") || msg.startsWith("p:") || msg.startsWith("q:")) resumeOutputs();
    else if (msg != "x:manual" && msg != "x:auto") return;   // (manual/auto only set the mode; they never switch outputs on)
  }
  if (msg.startsWith("t:")) { touchLine = msg; return; }       // only the newest touch matters
  if (msg.startsWith("p:") && msg.length() >= 4) {             // slider: only the newest value per servo matters
    char c = msg.c_str()[2];
    int idx = (c == 'r') ? A_RARM : (c == 'l') ? A_LARM : (c == 'n') ? A_NECK : (c == 'b') ? A_BASE : -1;
    if (idx >= 0) {
      int v = atoi(msg.c_str() + 3);
      if (idx == A_NECK) v = neckFromWeb(v);
      pendingPos[idx] = v; pendingMask |= (uint8_t)(1 << idx);
    }
    return;
  }
  int next = (qTail + 1) % QSIZE;
  if (next == qHead) qHead = (qHead + 1) % QSIZE;               // queue full: drop the oldest
  inbox[qTail] = msg;
  qTail = next;
}

void handleLine(const String& l) {
  if (l.startsWith("q:")) { onSequence(l.substring(2)); return; }
  if (l.startsWith("x:")) { onControl(l.substring(2)); return; }
  if (manualMode) return;                        // in manual mode the website's mood/state/touch/actions are ignored
  if (l.startsWith("a:")) startAction(l.substring(2));
  else if (l.startsWith("m:")) onMood(l.substring(2));
  else if (l.startsWith("s:")) onState(l.substring(2));
  else if (l.startsWith("t:")) {
    int x = 0, y = 0;
    if (sscanf(l.c_str() + 2, "%d,%d", &x, &y) >= 1) onTouch(constrain(x, -100, 100), constrain(y, -100, 100));
  } else {
    Serial.print("Ignored: "); Serial.println(l);
  }
}

// Serial Monitor testing:
//   wave / nod / look_up / ...  any action name
//   mood happy                pretend the website changed the mood
//   state talk                pretend it is talking (idle, listen, hear, think, talk)
//   touch 60                  pretend you touched the screen at x = 60 (-100 to 100)
//   idle off / idle on        pause or resume all automatic behavior
//   cal rarm|larm|neck|base <0-180>   move ONE servo with NO soft limits, to find its real end points
bool handleSpecial(const String& cmd) {
  if (cmd == "lock" || cmd == "stop") { stopOutputs("serial"); return true; }   // Phase 3B
  if (cmd == "neck off") { neckForcedOff = true; cutNeck(); Serial.println("Neck channel OFF: no pulses are sent"); return true; }
  if (cmd.startsWith("neckpulse ")) {          // neckpulse 102 512  (ticks; 4096 ticks = 20 ms)
    int a = 0, b = 0;
    if (sscanf(cmd.c_str(), "neckpulse %d %d", &a, &b) == 2 && a >= 80 && b <= 540 && b - a >= 200) {
      pulseMin[A_NECK] = a; pulseMax[A_NECK] = b;
      if (neckAllowed()) lastPulse[A_NECK] = -1;
      Serial.print("Neck pulse range now "); Serial.print(a); Serial.print(" to "); Serial.println(b);
    } else Serial.println("Usage: neckpulse <min> <max>   (min 80 or more, max 540 or less, at least 200 apart)");
    return true;
  }
  if (cmd == "neck on")  { neckForcedOff = false; Serial.println("Neck channel ON"); return true; }
  if (cmd == "status") {
    Serial.print("Neck: enabled="); Serial.print(NECK_ENABLED);
    Serial.print(" forcedOff="); Serial.print(neckForcedOff);
    Serial.print(" outputsOff="); Serial.print(outputsOff); Serial.print(" why="); Serial.print(stopWhy);
    Serial.print(" lastPulse="); Serial.print(lastPulse[A_NECK]);
    Serial.print(" pulseRange="); Serial.print(pulseMin[A_NECK]); Serial.print("-"); Serial.println(pulseMax[A_NECK]);
    return true;
  }
  if (cmd == "idle off") { idleEnabled = false; Serial.println("Automatic behavior OFF"); return true; }
  if (cmd == "idle on")  { idleEnabled = true; nextIdleAt = millis() + 3000; Serial.println("Automatic behavior ON"); return true; }
  if (cmd == "manual on")  { onControl("manual"); return true; }
  if (cmd == "manual off") { onControl("auto"); return true; }
  if (cmd.startsWith("mood "))  { handleLine(String("m:") + cmd.substring(5)); return true; }
  if (cmd.startsWith("state ")) { handleLine(String("s:") + cmd.substring(6)); return true; }
  if (cmd.startsWith("touch ")) { handleLine(String("t:") + cmd.substring(6)); return true; }
  if (cmd.startsWith("cal ")) {
    char w[8]; int a;
    if (sscanf(cmd.c_str(), "cal %7s %d", w, &a) == 2) {
      int i = -1;
      if (!strcmp(w, "rarm")) i = A_RARM;
      else if (!strcmp(w, "larm")) i = A_LARM;
      else if (!strcmp(w, "neck")) i = A_NECK;
      else if (!strcmp(w, "base")) i = A_BASE;
      if (i >= 0) {
        idleEnabled = false; seqActive = false;
        a = (i == A_NECK) ? constrain(a, NECK_MIN, NECK_MAX) : constrain(a, 0, 180);   // the neck keeps its limits even in cal
        ax[i].from = ax[i].cur; ax[i].to = (float)a; ax[i].t0 = millis(); ax[i].dur = 700;
        Serial.print("CAL "); Serial.print(w); Serial.print(" -> "); Serial.print(a);
        Serial.println(" (no limits). Automatic behavior is OFF; type 'idle on' to resume.");
        return true;
      }
    }
    Serial.println("Usage: cal rarm|larm|neck|base <0-180>");
    return true;
  }
  return false;
}

void readSerial() {
  if (!Serial.available()) return;
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  cmd.toLowerCase();
  if (!cmd.length()) return;
  if (outputsOff && cmd != "stop" && cmd != "lock" && cmd != "status") resumeOutputs();   // a typed command is deliberate
  if (!handleSpecial(cmd)) startAction(cmd);
}

bool wifiBegun = false, wasWifi = false;
uint32_t lastWifiTry = 0, lastMqttTry = 0;

void connectMQTT() {
  Serial.print("Connecting to MQTT... ");
  String clientId = "jasmn-robot-" + String((uint32_t)ESP.getEfuseMac(), HEX);
  // the "will" tells the phone at once if the robot's own connection dies
  if (mqtt.connect(clientId.c_str(), MQTT_USER, MQTT_PASS, SAFE_STATUS, 0, false, "{\"off\":1}")) {
    Serial.println("connected");
    if (mqtt.subscribe(MQTT_TOPIC)) Serial.println("Subscribed to command topic");
    else Serial.println("Subscribe failed (check the Authorization rule for jasmn-robot)");
    if (mqtt.subscribe(SAFE_CTL)) Serial.println("Subscribed to safety topic");
    else Serial.println("Safety subscribe failed: STOP from the phone will not reach the robot");
    statusDue = true;
  } else {
    Serial.print("failed, state=");
    Serial.println(mqtt.state());   // 4 = bad user/password, 5 = not authorized
  }
}

void maintainConnections(uint32_t now) {
  if (WiFi.status() != WL_CONNECTED) {
    wasWifi = false;
    if (!wifiBegun || now - lastWifiTry > 15000) {
      wifiBegun = true; lastWifiTry = now;
      Serial.println("Wi-Fi: connecting (needs a 2.4 GHz network)...");
      WiFi.disconnect();
      WiFi.begin(WIFI_SSID, WIFI_PASS);
    }
    return;
  }
  if (!wasWifi) { wasWifi = true; Serial.print("Wi-Fi connected, IP "); Serial.println(WiFi.localIP()); }
  if (!mqtt.connected() && now - lastMqttTry > 5000) { lastMqttTry = now; connectMQTT(); }
}

void setup() {
  Serial.begin(115200);
  randomSeed(esp_random());
  Wire.begin(21, 22);
  pwm.begin();
  for (int c = 0; c < 16; c++) pwm.setPWM(c, 0, 4096);   // Phase 3B: EVERY channel fully OFF first; the normal movement code starts the outputs a moment later.
  pwm.setPWMFreq(50);
  bootId = String((uint32_t)esp_random() | 0x10000000UL, HEX);
  // The rest pose is the logical start; the normal movement code sends it a moment after start-up.
  for (int i = 0; i < NUM_AX; i++) {
    ax[i].cur = ax[i].from = ax[i].to = (float)REST[i];
    ax[i].t0 = millis(); ax[i].dur = 1;
    lastPulse[i] = 0;
  }

  secureClient.setInsecure();   // encrypted connection; skips checking the server certificate
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onMessage);
  mqtt.setKeepAlive(30);
  mqtt.setSocketTimeout(5);
  mqtt.setBufferSize(1024);     // room for the longer movement messages
  WiFi.mode(WIFI_STA);

  lastInteract = millis();
  nextIdleAt = millis() + 4000;
  Serial.println("JASMN v11 (simple STOP) ready. STOP or a lost connection switches every servo output off. Serial: status, stop, neck off");
}

void loop() {
  mqtt.loop();                               // heartbeats are processed inside this call (they stamp lastHbOk with a newer millis())
  uint32_t now = millis();                   // Phase 3B fix: read the clock AFTER mqtt.loop(), never before it
  safetyCheck(now);                          // Phase 3B: a lost link locks BEFORE anything below can block or move
  maintainConnections(now);                  // may block while reconnecting: the outputs are already off then
  now = millis();                            // Phase 3B fix: fresh reading after a possibly long blocking reconnect
  readSerial();

  while (qHead != qTail) {
    String l = inbox[qHead];
    qHead = (qHead + 1) % QSIZE;
    handleLine(l);
  }
  applyPositions();
  if (touchLine.length()) {
    String t = touchLine;
    touchLine = "";
    handleLine(t);
  }

  if (!outputsOff) { runSequence(now); directorTick(now); }   // no automatic gesture while the outputs are off
  updateServos(now);
  statusTick(now);
}
