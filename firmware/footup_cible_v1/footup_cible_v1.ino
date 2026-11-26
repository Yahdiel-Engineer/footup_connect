// ============================================================
//  Foot'Up — firmware de la cible connectée
//  Carte : ESP32-C3 SuperMini
//  Capteur : ADXL375 (I2C, adresse 0x53)
//  LED : anneau WS2812B 24 LED
// ============================================================
#include <Wire.h>
#include <Adafruit_NeoPixel.h>
#include <BLE.h>             // API BLE du core ESP32 4.x
#include <ArduinoJson.h>
#include <Preferences.h>

// ─── Pins (adaptées au câblage du module) ───
#define SDA_PIN    6
#define SCL_PIN    7
#define INT1_PIN   3        // câblé, réservé pour une future version
#define LED_PIN    10
#define NB_LED     24
#define LUMINOSITE 60       // 0 à 255 — rester bas pour économiser la batterie

// ─── ADXL375 ───
#define ADXL_ADDR    0x53   // SDO relié au GND
#define ADXL_ECHELLE 0.049  // 1 unité = 0,049 g

// ─── BLE (inchangé : l'application continue de fonctionner) ───
static const BLEUUID SERVICE_UUID("0000ff00-0000-1000-8000-00805f9b34fb");
static const BLEUUID CHAR_SENSOR_UUID("0000ff01-0000-1000-8000-00805f9b34fb");
static const BLEUUID CHAR_PAIRING_UUID("0000abcd-0000-1000-8000-00805f9b34fb");
#define BLE_NAME          "FootUp-Cible-01"

// ─── Impact ───
#define SEUIL_G        3.0    // seuil de détection d'un impact (en g)
#define MASSE_BALLON   0.23   // kg
#define ANTI_REBOND    2000   // ms entre deux impacts
#define DUREE_PIC_MS   30     // durée pendant laquelle on cherche le pic après détection
#define PIC_MAX_G      100.0  // pic qui correspond à « anneau tout rouge »

// ─── Calibration de la vitesse (À AJUSTER après les essais) ───
// vitesse (m/s) = COEF_VITESSE × pic (g)
// Valeur provisoire : à remplacer par celle trouvée avec des tirs à vitesse connue.
#define COEF_VITESSE   0.3

// ─── Objets ───
Adafruit_NeoPixel anneau(NB_LED, LED_PIN, NEO_GRB + NEO_KHZ800);
Preferences preferences;
BLEServer server;              // handles « vides » tant que setup() ne les a pas créés
BLECharacteristic sensorChar;
BLECharacteristic pairingChar;

// ─── État ───
volatile bool deviceConnected = false;   // modifié depuis la tâche BLE
volatile bool flashConnexion = false;
unsigned long dernierImpact = 0;
bool ledsOn = false;
unsigned long tempsAllumage = 0;
String pairingToken = "";
bool capteurOK = false;
unsigned long dernierEssaiCapteur = 0;

// ============================================================
//  ADXL375
// ============================================================
void ecrireRegistre(uint8_t reg, uint8_t val) {
  Wire.beginTransmission(ADXL_ADDR);
  Wire.write(reg);
  Wire.write(val);
  Wire.endTransmission();
}

uint8_t lireRegistre(uint8_t reg) {
  Wire.beginTransmission(ADXL_ADDR);
  Wire.write(reg);
  Wire.endTransmission(false);
  Wire.requestFrom(ADXL_ADDR, 1);
  return Wire.available() ? Wire.read() : 0;
}

bool initADXL() {
  if (lireRegistre(0x00) != 0xE5) return false;  // 0xE5 = identifiant de l'ADXL375
  ecrireRegistre(0x2C, 0x0F);  // 3200 mesures par seconde
  ecrireRegistre(0x31, 0x0B);  // format des données
  ecrireRegistre(0x2D, 0x08);  // démarrage des mesures
  return true;
}

// Lit les 3 axes en g
void lireAxes(float &x, float &y, float &z) {
  uint8_t d[6];
  Wire.beginTransmission(ADXL_ADDR);
  Wire.write(0x32);
  Wire.endTransmission(false);
  Wire.requestFrom(ADXL_ADDR, 6);
  for (int i = 0; i < 6; i++) d[i] = Wire.available() ? Wire.read() : 0;
  x = (int16_t)(d[0] | (d[1] << 8)) * ADXL_ECHELLE;
  y = (int16_t)(d[2] | (d[3] << 8)) * ADXL_ECHELLE;
  z = (int16_t)(d[4] | (d[5] << 8)) * ADXL_ECHELLE;
}

// Accélération totale sans la gravité (en g)
float accSansGravite(float x, float y, float z) {
  float a = sqrt(x * x + y * y + z * z) - 1.0;
  return a < 0 ? 0 : a;
}

// ============================================================
//  Anneau LED
// ============================================================
void remplir(uint32_t couleur) {
  for (int i = 0; i < NB_LED; i++) anneau.setPixelColor(i, couleur);
  anneau.show();
}

void eteindreLEDs() {
  anneau.clear();
  anneau.show();
  ledsOn = false;
}

// Couleur selon la puissance : vert (faible) → jaune → rouge (fort)
void afficherImpact(float pic) {
  float t = constrain((pic - SEUIL_G) / (PIC_MAX_G - SEUIL_G), 0.0, 1.0);
  uint16_t teinte = (uint16_t)(21845 * (1.0 - t));   // 21845 = vert, 0 = rouge
  remplir(anneau.gamma32(anneau.ColorHSV(teinte)));
  ledsOn = true;
  tempsAllumage = millis();
}

void animationDemarrage() {
  for (int i = 0; i < NB_LED; i++) {
    anneau.setPixelColor(i, anneau.Color(0, 0, 255));
    anneau.show();
    delay(30);
  }
  delay(200);
  eteindreLEDs();
}

// Non bloquant : le BLE continue de tourner, on réessaie toutes les 2 s dans loop()
void erreurCapteur() {
  Serial.println("ADXL375 non detecte ! (le BLE reste actif)");
  Serial.println("Verifier : 3V3 -> VCC/VS/CS, GND -> GND/SDO, 6 -> SDA, 7 -> SCL");
  remplir(anneau.Color(255, 0, 0)); delay(150);   // court flash rouge
  remplir(0);
}

// ============================================================
//  BLE
// ============================================================
String getOrCreateToken() {
  preferences.begin("footup", false);
  String token = preferences.getString("token", "");
  if (token == "") {
    uint64_t mac = ESP.getEfuseMac();
    token = String((uint32_t)(mac >> 32), HEX) + String((uint32_t)mac, HEX);
    token.toUpperCase();
    preferences.putString("token", token);
  }
  preferences.end();
  return token;
}

void sendImpactBLE(float acc, float force, float v, float x, float y, float z) {
  if (!deviceConnected) return;
  StaticJsonDocument<256> doc;
  doc["acceleration"] = acc;
  doc["force"] = force;
  doc["vitesse"] = v;
  doc["x"] = x; doc["y"] = y; doc["z"] = z;
  doc["is_impact"] = true;
  String out;
  serializeJson(doc, out);
  sensorChar.setValue(out);               // String : envoie le texte JSON (c_str() enverrait l'adresse memoire)
  sensorChar.notify();
}

// ============================================================
//  Setup
// ============================================================
void setup() {
  Serial.begin(115200);
  delay(1000);

  anneau.begin();
  anneau.setBrightness(LUMINOSITE);
  eteindreLEDs();
  animationDemarrage();

  pairingToken = getOrCreateToken();

  // Le BLE démarre en premier : la cible reste visible même sans capteur
  BTStatus st = BLE.begin(BLE_NAME);
  if (!st) Serial.printf("Echec BLE.begin (%s)\n", st.toString());
  server = BLE.createServer();
  server.onConnect([](BLEServer &s, const BLEConnInfo &conn) {
    deviceConnected = true;
    flashConnexion = true;             // flash vert géré dans loop()
  });
  server.onDisconnect([](BLEServer &s, const BLEConnInfo &conn, uint8_t reason) {
    deviceConnected = false;
    BLE.startAdvertising();
  });
  BLEService svc = server.createService(SERVICE_UUID);
  // Le descripteur 0x2902 (abonnement aux notifications) est créé automatiquement
  sensorChar = svc.createCharacteristic(CHAR_SENSOR_UUID, BLEProperty::Notify | BLEProperty::Read, BLEPermission::ReadOpen);  // Read obligatoire avec ReadOpen en 4.x, sinon ff01 est refusee
  pairingChar = svc.createCharacteristic(CHAR_PAIRING_UUID, BLEProperty::Read, BLEPermission::ReadOpen);
  pairingChar.setValue(pairingToken);
  st = server.start();                 // obligatoire en 4.x
  if (!st) Serial.printf("Echec server.start (%s)\n", st.toString());
  BLEAdvertising adv = BLE.getAdvertising();
  adv.addServiceUUID(SERVICE_UUID);
  adv.setName(BLE_NAME);               // nom visible lors du scan de l'application
  adv.setScanResponse(true);
  st = adv.start();
  if (!st) Serial.printf("Echec advertising (%s)\n", st.toString());
  Serial.println("BLE pret : " BLE_NAME);

  Wire.begin(SDA_PIN, SCL_PIN);
  Wire.setClock(400000);
  capteurOK = initADXL();
  if (capteurOK) Serial.println("ADXL375 OK");
  else           erreurCapteur();
}

// ============================================================
//  Loop
// ============================================================
void loop() {
  // Extinction de l'anneau 3 s après un impact
  if (ledsOn && millis() - tempsAllumage > 3000) eteindreLEDs();

  // Petit flash vert quand l'application se connecte
  if (flashConnexion) {
    flashConnexion = false;
    remplir(anneau.Color(0, 255, 0));
    delay(300);
    eteindreLEDs();
  }

  // Sans capteur : on réessaie toutes les 2 s, le BLE reste visible
  if (!capteurOK) {
    if (millis() - dernierEssaiCapteur > 2000) {
      dernierEssaiCapteur = millis();
      capteurOK = initADXL();
      if (capteurOK) Serial.println("ADXL375 OK");
      else           erreurCapteur();
    }
    delay(10);
    return;
  }

  float x, y, z;
  lireAxes(x, y, z);
  float acc = accSansGravite(x, y, z);
  unsigned long now = millis();

  if (acc > SEUIL_G && now - dernierImpact > ANTI_REBOND) {
    // On cherche le pic pendant DUREE_PIC_MS, à pleine vitesse de lecture
    float pic = acc, px = x, py = y, pz = z;
    unsigned long debut = millis();
    while (millis() - debut < DUREE_PIC_MS) {
      lireAxes(x, y, z);
      float a = accSansGravite(x, y, z);
      if (a > pic) { pic = a; px = x; py = y; pz = z; }
    }
    dernierImpact = millis();

    float vitesse = COEF_VITESSE * pic;           // m/s, à calibrer
    float force = MASSE_BALLON * pic * 9.81;

    Serial.print("IMPACT ! pic = "); Serial.print(pic, 1);
    Serial.print(" g | vitesse = ");  Serial.print(vitesse, 2);
    Serial.print(" m/s ("); Serial.print(vitesse * 3.6, 1); Serial.println(" km/h)");

    afficherImpact(pic);
    sendImpactBLE(pic, force, vitesse, px, py, pz);
  }

  delayMicroseconds(300);   // ≈ rythme du capteur (3200 mesures/s)
}
