// ============================================================
//  Foot'Up - firmware de la cible connectee (version 2)
//  Carte : ESP32-C3 SuperMini
//  Capteur : ADXL375 (I2C, adresse 0x53), INT1 sur GPIO3
//  LED : anneau WS2812B 24 LED sur GPIO10
//
//  Nouveautes de la version 2 :
//   - API BLE du core ESP32 4.x (BLE.h, NimBLE sur ESP32-C3)
//   - nom Bluetooth "FootUp-Cible-XX" (NUMERO_CIBLE, a changer pour chaque cible)
//   - tirs (seuil SEUIL_G) comptes et envoyes a l'application UNIQUEMENT pendant
//     une partie : l'application ecrit "jeu:1" / "jeu:0" sur la caracteristique ff02
//   - pendant une partie, l'application allume les cibles ("#RRGGBB:mode:lum", "off")
//     pour les modes Flash, Sequence, Memoire, Fausses cibles...
//   - gestion depuis l'application : "identifier" (clignote en blanc 3 s),
//     "nom:..." (nouveau nom Bluetooth garde en memoire, la cible redemarre)
//   - l'anneau ne s'allume que pendant une partie
//     (sauf animation d'allumage, clignotement bleu d'attente d'appairage,
//      flash vert de connexion, identification et clignotement rouge d'extinction)
//   - marche / veille par 3 tapes sur la cible (seuil SEUIL_REVEIL_G)
//   - veille automatique apres INACTIVITE_MS sans connexion
//   - puissance Bluetooth reglable (PUISSANCE_BLE)
//
//  Compilation : carte "ESP32C3 Dev Module", USB CDC On Boot = Enabled.
// ============================================================
#include <Wire.h>
#include <Adafruit_NeoPixel.h>
#include <BLE.h>             // API BLE du core ESP32 4.x
#include <ArduinoJson.h>
#include <Preferences.h>
#include <esp_sleep.h>
#include <driver/gpio.h>

// --- Pins (adaptees au cablage du module) ---
#define SDA_PIN    6
#define SCL_PIN    7
#define INT1_PIN   3        // sert a reveiller la cible (GPIO 0 a 5 uniquement)
#define LED_PIN    10
#define NB_LED     24
#define LUMINOSITE 60       // 0 a 255 - rester bas pour economiser la batterie

// --- ADXL375 ---
#define ADXL_ADDR    0x53   // SDO relie au GND
#define ADXL_ECHELLE 0.049  // 1 unite = 0,049 g

// --- BLE (UUID inchanges : l'application continue de fonctionner) ---
static const BLEUUID SERVICE_UUID("0000ff00-0000-1000-8000-00805f9b34fb");
static const BLEUUID CHAR_SENSOR_UUID("0000ff01-0000-1000-8000-00805f9b34fb");
static const BLEUUID CHAR_PAIRING_UUID("0000abcd-0000-1000-8000-00805f9b34fb");
// Commandes de l'application (ecriture) :
//   "jeu:1" = debut de partie, "jeu:0" = fin de partie
//   "#RRGGBB:mode:luminosite" = allumer la cible (mode static / blink / pulse / off, luminosite 0-100)
//   "off" = eteindre la cible
//   Les commandes d'allumage ne sont acceptees que pendant une partie.
static const BLEUUID CHAR_COMMANDE_UUID("0000ff02-0000-1000-8000-00805f9b34fb");
// Numero de la cible : changer ici avant de televerser sur chaque cible
#define NUMERO_CIBLE      "01"                       // "01" pour la cible 1, "02" pour la cible 2...
#define BLE_NAME          "FootUp-Cible-" NUMERO_CIBLE

// Puissance d'emission Bluetooth = portee, en dBm.
// Valeurs possibles : -12, -9, -6, -3, 0 (portee courte, economise la batterie),
// 3, 6, 9 (+9 dBm, portee maximale testee ici).
#define PUISSANCE_BLE  9

// --- Impacts (pendant une partie) ---
#define SEUIL_G        12.0   // seuil de detection d'un tir (en g) - compte seulement pendant une partie
#define MASSE_BALLON   0.23   // kg
#define ANTI_REBOND    500    // ms entre deux impacts (filtre les rebonds d'une meme frappe ; 2000 bridait les modes rapides)
#define FLASH_IMPACT_MS 400   // duree d'affichage de la force d'un tir, puis retour a l'allumage demande par l'application
#define DUREE_PIC_MS   30     // duree pendant laquelle on cherche le pic apres detection
#define PIC_MAX_G      100.0  // pic qui correspond a "anneau tout rouge"

// --- Calibration de la vitesse (A AJUSTER apres les essais) ---
// vitesse (m/s) = COEF_VITESSE x pic (g)
#define COEF_VITESSE   0.3

// --- Marche / veille par tapes ---
#define SEUIL_REVEIL_G       8.0     // seuil d'une tape de marche/arret (en g), x2 apres essais, different du seuil de tir
#define NB_TAPES             3       // nombre de tapes pour allumer ou eteindre
#define FENETRE_TAPES_MS     2500    // les tapes doivent arriver dans ce delai
#define TAPE_ANTI_REBOND_MS  150     // une meme tape n'est comptee qu'une fois
#define INACTIVITE_MS        300000  // veille automatique apres 5 min sans application connectee (0 = jamais)

// --- Attente d'appairage : clignotement bleu tant que l'application n'est pas connectee ---
#define PERIODE_APPAIRAGE_MS 1000    // un flash par seconde
#define FLASH_APPAIRAGE_MS   200     // duree du flash
#define DIAG_MS              3000    // message d'etat sur le moniteur serie toutes les 3 s

// --- Objets ---
Adafruit_NeoPixel anneau(NB_LED, LED_PIN, NEO_GRB + NEO_KHZ800);
Preferences preferences;
BLEServer server;              // handles "vides" tant que setup() ne les a pas crees
BLECharacteristic sensorChar;
BLECharacteristic pairingChar;
BLECharacteristic commandeChar;

// --- Etat ---
volatile bool deviceConnected = false;
volatile bool flashConnexion = false;
volatile bool vientDeSeDeconnecter = false;
volatile bool partieEnCours = false;     // vrai uniquement pendant un mode de jeu lance depuis l'application
volatile bool finDePartie = false;       // demande d'extinction de l'anneau (geree dans loop())
// Allumage demande par l'application (ecrit par la tache BLE, applique dans loop())
volatile bool nouvelleCommandeLED = false;
volatile uint32_t couleurDemandee = 0;
volatile uint8_t modeDemande = 0;        // 0 eteint, 1 fixe, 2 clignote, 3 pulse
volatile uint8_t lumDemandee = 100;      // 0 a 100 %
uint32_t couleurLED = 0;                 // allumage en cours
uint8_t modeLED = 0;
uint8_t lumLED = 100;
bool flashImpactActif = false;           // affichage de la force d'un tir en cours
unsigned long finFlashImpact = 0;
// Gestion de la cible depuis l'application (ecran "Mes cibles")
volatile bool demandeIdentification = false;   // "identifier" : clignotement blanc 3 s
unsigned long finIdentification = 0;
bool identificationActive = false;
volatile bool demandeRenommage = false;        // "nom:..." : enregistre le nom puis redemarre
char nouveauNom[33] = "";
String nomCible = BLE_NAME;                     // nom Bluetooth reel (lu au demarrage)
unsigned long dernierImpact = 0;
bool ledsOn = false;
unsigned long tempsAllumage = 0;
String pairingToken = "";
bool capteurOK = false;
unsigned long dernierEssaiCapteur = 0;
unsigned long derniereActivite = 0;
bool flashAppairage = false;     // etat courant du clignotement bleu
unsigned long dernierDiag = 0;
int nbTapes = 0;
unsigned long premiereTape = 0;
unsigned long derniereTape = 0;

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

bool capteurPresent() {
  return lireRegistre(0x00) == 0xE5;  // 0xE5 = identifiant de l'ADXL375
}

// Configuration "cible allumee" : mesures rapides, pas d'interruption
bool initADXL() {
  if (!capteurPresent()) return false;
  ecrireRegistre(0x2E, 0x00);  // interruptions desactivees
  ecrireRegistre(0x2C, 0x0F);  // 3200 mesures par seconde
  ecrireRegistre(0x31, 0x0B);  // format des donnees (INT1 actif a l'etat haut)
  ecrireRegistre(0x2D, 0x08);  // demarrage des mesures
  lireRegistre(0x30);          // efface une eventuelle interruption en attente
  return true;
}

// Configuration "veille" : le capteur reste eveille et leve INT1 au premier choc
void configurerReveilADXL() {
  uint8_t seuil = (uint8_t)ceil(SEUIL_REVEIL_G / 0.78);  // THRESH_ACT : 780 mg par unite
  if (seuil < 1) seuil = 1;
  ecrireRegistre(0x2E, 0x00);  // interruptions desactivees pendant le reglage
  ecrireRegistre(0x2C, 0x0D);  // 800 mesures par seconde (assez pour voir une tape)
  ecrireRegistre(0x31, 0x0B);  // format des donnees, INT1 actif a l'etat haut
  ecrireRegistre(0x24, seuil); // seuil d'activite
  ecrireRegistre(0x27, 0xF0);  // activite en mode "variation" sur X, Y et Z
  ecrireRegistre(0x2F, 0x00);  // toutes les interruptions vers INT1
  ecrireRegistre(0x2D, 0x08);  // mesures actives
  lireRegistre(0x30);          // efface
  ecrireRegistre(0x2E, 0x10);  // active l'interruption "activite"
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

// Acceleration totale sans la gravite (en g)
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

// Couleur selon la puissance : vert (faible) -> jaune -> rouge (fort)
void afficherImpact(float pic) {
  float t = constrain((pic - SEUIL_G) / (PIC_MAX_G - SEUIL_G), 0.0, 1.0);
  uint16_t teinte = (uint16_t)(21845 * (1.0 - t));   // 21845 = vert, 0 = rouge
  remplir(anneau.gamma32(anneau.ColorHSV(teinte)));
  // affichage court : loop() remet ensuite l'allumage demande par l'application
  flashImpactActif = true;
  finFlashImpact = millis() + FLASH_IMPACT_MS;
}

// Allumage demande par l'application (couleurLED / modeLED / lumLED).
// forcer = redessiner meme si rien n'a change (nouvelle commande, fin du flash d'impact).
void afficherCommande(unsigned long now, bool forcer) {
  static uint8_t dernierNiveau = 255;
  static unsigned long dernierRendu = 0;
  uint8_t niveau;
  if (modeLED == 0)      niveau = 0;
  else if (modeLED == 1) niveau = 255;
  else if (modeLED == 2) niveau = (now % 500) < 250 ? 255 : 0;                       // clignote 2 fois / s
  else {                                                                              // pulse (1,2 s)
    if (!forcer && now - dernierRendu < 20) return;                                   // ~50 images / s suffisent
    float ph = (now % 1200) / 1200.0;
    niveau = (uint8_t)(40 + 215 * (0.5 - 0.5 * cos(2 * PI * ph)));
  }
  if (!forcer && niveau == dernierNiveau) return;
  dernierNiveau = niveau;
  dernierRendu = now;
  uint16_t k = (uint16_t)niveau * lumLED / 100;                                       // 0 a 255
  uint8_t r = (couleurLED >> 16) & 0xFF, g = (couleurLED >> 8) & 0xFF, b = couleurLED & 0xFF;
  if (k == 0) { anneau.clear(); anneau.show(); }
  else        remplir(anneau.Color(r * k / 255, g * k / 255, b * k / 255));
}

// Jeu de lumiere a l'allumage : arc-en-ciel qui tourne 2 fois, puis flash vert
void animationAllumage() {
  for (int pas = 0; pas < NB_LED * 2; pas++) {
    for (int i = 0; i < NB_LED; i++) {
      uint16_t teinte = (uint16_t)(((i + pas) % NB_LED) * 65536L / NB_LED);
      anneau.setPixelColor(i, anneau.gamma32(anneau.ColorHSV(teinte)));
    }
    anneau.show();
    delay(25);
  }
  remplir(anneau.Color(0, 255, 0));
  delay(300);
  eteindreLEDs();
}

// Attente d'appairage : flash bleu 200 ms chaque seconde (non bloquant)
void clignotementAppairage(unsigned long now) {
  bool allume = (now % PERIODE_APPAIRAGE_MS) < FLASH_APPAIRAGE_MS;
  if (allume == flashAppairage) return;      // on ne rafraichit l'anneau qu'au changement
  flashAppairage = allume;
  if (allume) remplir(anneau.Color(0, 0, 255));
  else        { anneau.clear(); anneau.show(); }
}

// Extinction : 3 clignotements rouges
void clignotementExtinction() {
  for (int i = 0; i < 3; i++) {
    remplir(anneau.Color(255, 0, 0));
    delay(200);
    eteindreLEDs();
    delay(200);
  }
}

// ============================================================
//  Veille (deep sleep)
// ============================================================
void dormir(bool avecClignotement) {
  Serial.println("Mise en veille.");
  if (avecClignotement) clignotementExtinction();
  eteindreLEDs();

  configurerReveilADXL();

  // On attend que la cible soit immobile, sinon elle se reveillerait tout de suite
  unsigned long debut = millis();
  while (digitalRead(INT1_PIN) == HIGH && millis() - debut < 2000) {
    lireRegistre(0x30);
    delay(10);
  }

  // Fil de donnees de l'anneau force a 0 V pendant la veille (evite des LED allumees au hasard)
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);
  gpio_hold_en((gpio_num_t)LED_PIN);
  gpio_deep_sleep_hold_en();   // si cette ligne provoque une erreur de compilation, la supprimer

  esp_sleep_enable_gpio_wakeup_on_hp_periph_powerdown(1ULL << INT1_PIN, ESP_GPIO_WAKEUP_GPIO_HIGH);
  Serial.flush();
  esp_deep_sleep_start();      // la carte redemarre depuis setup() au reveil
}

// Apres un reveil par INT1 : la tape qui a reveille compte pour 1,
// il faut les autres dans FENETRE_TAPES_MS, sinon on se rendort.
bool confirmerReveil() {
  if (!capteurPresent()) return false;
  int n = 1;
  unsigned long debut = millis();
  unsigned long derniere = millis();
  lireRegistre(0x30);
  while (millis() - debut < FENETRE_TAPES_MS) {
    float x, y, z;
    lireAxes(x, y, z);
    if (accSansGravite(x, y, z) > SEUIL_REVEIL_G && millis() - derniere > TAPE_ANTI_REBOND_MS) {
      n++;
      derniere = millis();
      if (n >= NB_TAPES) return true;
    }
    delayMicroseconds(500);
  }
  return false;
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

// Nom Bluetooth : celui choisi depuis l'application (commande "nom:..."), sinon BLE_NAME
String lireNomCible() {
  preferences.begin("footup", true);
  String nom = preferences.getString("nom", BLE_NAME);
  preferences.end();
  return nom.length() ? nom : String(BLE_NAME);
}

// Nettoie le nom envoye par l'application : lettres, chiffres, espace, - et _.
// Le prefixe "FootUp-" est garde (l'application ne retrouve que les noms contenant "footup")
// et le nom complet fait 20 caracteres max pour tenir dans l'annonce Bluetooth (31 octets).
String normaliserNom(String brut) {
  String propre = "";
  for (size_t i = 0; i < brut.length(); i++) {
    char c = brut[i];
    if (isalnum((unsigned char)c) || c == ' ' || c == '-' || c == '_') propre += c;
  }
  propre.trim();
  if (propre.length() == 0) return "";                       // vide = retour au nom d'origine
  String bas = propre; bas.toLowerCase();
  if (bas.startsWith("footup")) { propre = propre.substring(0, 20); propre.trim(); return propre; }
  propre = propre.substring(0, 13);
  propre.trim();
  return String("FootUp-") + propre;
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
  // Laisse au PC le temps d'ouvrir le moniteur serie (USB natif), sans bloquer sur batterie
  unsigned long t0 = millis();
  while (!Serial && millis() - t0 < 1500) delay(10);
  nomCible = lireNomCible();
  Serial.printf("\n=== %s : demarrage (cause reveil %d) ===\n", nomCible.c_str(), (int)esp_sleep_get_wakeup_cause());

  // Libere le fil de l'anneau maintenu a 0 V pendant la veille
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);
  gpio_hold_dis((gpio_num_t)LED_PIN);

  pinMode(INT1_PIN, INPUT);
  Wire.begin(SDA_PIN, SCL_PIN);
  Wire.setClock(400000);

  // Reveil par une tape : on verifie qu'il y en a bien 3, sinon on se rendort sans LED
  if (esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_GPIO) {
    if (!confirmerReveil()) dormir(false);
  }
  // Ici : allumage par l'interrupteur, par RST, ou par 3 tapes confirmees

  anneau.begin();
  anneau.setBrightness(LUMINOSITE);
  eteindreLEDs();
  animationAllumage();

  pairingToken = getOrCreateToken();

  // Le BLE demarre en premier : la cible reste visible meme sans capteur
  BTStatus st = BLE.begin(nomCible);
  if (!st) Serial.printf("Echec BLE.begin (%s)\n", st.toString());
  BLE.setPower(PUISSANCE_BLE);
  server = BLE.createServer();
  server.onConnect([](BLEServer &s, const BLEConnInfo &conn) {
    deviceConnected = true;
    flashConnexion = true;             // flash vert gere dans loop()
  });
  server.onDisconnect([](BLEServer &s, const BLEConnInfo &conn, uint8_t reason) {
    deviceConnected = false;
    partieEnCours = false;             // plus d'application = plus de partie
    vientDeSeDeconnecter = true;       // relance le compteur d'inactivite
    BLE.startAdvertising();
  });
  BLEService svc = server.createService(SERVICE_UUID);
  // Le descripteur 0x2902 (abonnement aux notifications) est cree automatiquement
  sensorChar = svc.createCharacteristic(CHAR_SENSOR_UUID, BLEProperty::Notify | BLEProperty::Read, BLEPermission::ReadOpen);  // Read obligatoire avec ReadOpen en 4.x, sinon ff01 est refusee
  pairingChar = svc.createCharacteristic(CHAR_PAIRING_UUID, BLEProperty::Read, BLEPermission::ReadOpen);
  pairingChar.setValue(pairingToken);
  commandeChar = svc.createCharacteristic(CHAR_COMMANDE_UUID, BLEProperty::Write | BLEProperty::WriteNR, BLEPermission::WriteOpen);
  commandeChar.onWrite([](BLECharacteristic &chr, const BLEConnInfo &conn) {
    String cmd = chr.getStringValue();
    cmd.trim();
    if (cmd.startsWith("jeu:")) {
      partieEnCours = cmd.endsWith("1");
      if (!partieEnCours) finDePartie = true;
      Serial.printf("Commande application : %s\n", partieEnCours ? "debut de partie" : "fin de partie");
    } else if (cmd == "identifier") {
      demandeIdentification = true;        // accepte meme hors partie : c'est l'utilisateur qui le demande
    } else if (cmd.startsWith("nom:")) {
      String nom = cmd.substring(4);
      strncpy(nouveauNom, nom.c_str(), sizeof(nouveauNom) - 1);
      nouveauNom[sizeof(nouveauNom) - 1] = '\0';
      demandeRenommage = true;             // enregistre et redemarre depuis loop()
    } else if (cmd.startsWith("#") || cmd == "off") {
      if (!partieEnCours) return;          // hors partie, l'anneau reste eteint
      uint32_t couleur = 0;
      uint8_t mode = 0, lum = 100;
      if (cmd.startsWith("#") && cmd.length() >= 7) {
        couleur = strtoul(cmd.substring(1, 7).c_str(), nullptr, 16);
        int p1 = cmd.indexOf(':');
        int p2 = p1 >= 0 ? cmd.indexOf(':', p1 + 1) : -1;
        String m = p1 >= 0 ? cmd.substring(p1 + 1, p2 >= 0 ? p2 : cmd.length()) : String("static");
        if (p2 >= 0) lum = (uint8_t)constrain(cmd.substring(p2 + 1).toInt(), 0, 100);
        mode = m == "off" ? 0 : m == "blink" ? 2 : m == "pulse" ? 3 : 1;
      }
      couleurDemandee = couleur;
      modeDemande = mode;
      lumDemandee = lum;
      nouvelleCommandeLED = true;          // applique dans loop() (l'anneau n'est pilote que depuis loop)
    }
  });
  st = server.start();                // obligatoire en 4.x
  if (!st) Serial.printf("Echec server.start (%s)\n", st.toString());
  BLEAdvertising adv = BLE.getAdvertising();
  adv.addServiceUUID(SERVICE_UUID);
  adv.setName(nomCible);               // nom visible lors du scan de l'application
  adv.setScanResponse(true);
  st = adv.start();
  if (!st) Serial.printf("Echec advertising (%s)\n", st.toString());
  Serial.printf("BLE pret : %s\n", nomCible.c_str());

  capteurOK = initADXL();
  if (capteurOK) Serial.println("ADXL375 OK");
  else           Serial.println("ADXL375 non detecte ! (pas de veille possible tant qu'il manque)");

  derniereActivite = millis();
}

// ============================================================
//  Loop
// ============================================================
void loop() {
  unsigned long now = millis();

  // Petit flash vert quand l'application se connecte
  if (flashConnexion) {
    flashConnexion = false;
    remplir(anneau.Color(0, 255, 0));
    delay(300);
    eteindreLEDs();
  }

  // Application deconnectee : on eteint l'anneau et on relance le compteur d'inactivite
  if (vientDeSeDeconnecter) {
    vientDeSeDeconnecter = false;
    modeLED = 0;
    flashImpactActif = false;
    eteindreLEDs();
    flashAppairage = false;
    derniereActivite = millis();
    nbTapes = 0;
  }

  // Fin de partie demandee par l'application : on eteint l'anneau
  if (finDePartie) {
    finDePartie = false;
    modeLED = 0;
    flashImpactActif = false;
    eteindreLEDs();
  }

  // Allumage demande par l'application pendant une partie (modes Flash, Sequence, Memoire...)
  if (nouvelleCommandeLED) {
    nouvelleCommandeLED = false;
    couleurLED = couleurDemandee;
    modeLED = modeDemande;
    lumLED = lumDemandee;
    if (!flashImpactActif && !identificationActive) afficherCommande(now, true);
  }

  // "Identifier" depuis l'application : clignotement blanc rapide pendant 3 s
  if (demandeIdentification) {
    demandeIdentification = false;
    identificationActive = true;
    finIdentification = now + 3000;
  }
  if (identificationActive) {
    static bool blancAllume = false;
    if ((long)(now - finIdentification) >= 0) {
      identificationActive = false;
      blancAllume = false;
      if (deviceConnected && partieEnCours) afficherCommande(now, true);
      else eteindreLEDs();
    } else {
      bool allume = (now % 300) < 150;
      if (allume != blancAllume) {
        blancAllume = allume;
        if (allume) remplir(anneau.Color(255, 255, 255));
        else        { anneau.clear(); anneau.show(); }
      }
    }
  } else if (deviceConnected && partieEnCours) {
    if (flashImpactActif) {
      if ((long)(now - finFlashImpact) >= 0) { flashImpactActif = false; afficherCommande(now, true); }
    } else if (modeLED >= 2) {
      afficherCommande(now, false);        // animation clignote / pulse
    }
  }

  // Renommage depuis l'application : le nom est garde en memoire, la cible redemarre pour l'annoncer
  if (demandeRenommage) {
    demandeRenommage = false;
    String nom = normaliserNom(String(nouveauNom));
    preferences.begin("footup", false);
    if (nom.length()) preferences.putString("nom", nom);
    else              preferences.remove("nom");             // nom vide = nom d'origine
    preferences.end();
    Serial.printf("Nouveau nom : %s -> redemarrage\n", nom.length() ? nom.c_str() : BLE_NAME);
    remplir(anneau.Color(255, 255, 255));
    delay(300);
    eteindreLEDs();
    delay(200);                                                // laisse partir la reponse BLE
    ESP.restart();
  }

  // En attente de l'application : la cible clignote en bleu
  if (!deviceConnected) clignotementAppairage(now);
  else flashAppairage = false;

  // Etat sur le moniteur serie, pour le diagnostic
  if (now - dernierDiag > DIAG_MS) {
    dernierDiag = now;
    Serial.printf("[etat] %s | capteur %s\n",
                  !deviceConnected ? "attente d'appairage"
                  : (partieEnCours ? "partie en cours" : "application connectee, hors partie"),
                  capteurOK ? "OK" : "ABSENT");
  }

  // Sans capteur : on reessaie toutes les 2 s, le BLE reste visible, pas de veille
  if (!capteurOK) {
    if (now - dernierEssaiCapteur > 2000) {
      dernierEssaiCapteur = now;
      capteurOK = initADXL();
      if (capteurOK) Serial.println("ADXL375 OK");
      else           Serial.println("ADXL375 non detecte ! Verifier 3V3, GND, 6 -> SDA, 7 -> SCL");
    }
    delay(10);
    return;
  }

  float x, y, z;
  lireAxes(x, y, z);
  float acc = accSansGravite(x, y, z);
  now = millis();

  if (deviceConnected) {
    // --- Application connectee : les tirs ne comptent (LED + envoi) que pendant une partie ---
    derniereActivite = now;
    if (partieEnCours && acc > SEUIL_G && now - dernierImpact > ANTI_REBOND) {
      float pic = acc, px = x, py = y, pz = z;
      unsigned long debut = millis();
      while (millis() - debut < DUREE_PIC_MS) {
        lireAxes(x, y, z);
        float a = accSansGravite(x, y, z);
        if (a > pic) { pic = a; px = x; py = y; pz = z; }
      }
      dernierImpact = millis();

      float vitesse = COEF_VITESSE * pic;           // m/s, a calibrer
      float force = MASSE_BALLON * pic * 9.81;

      Serial.print("IMPACT ! pic = "); Serial.print(pic, 1);
      Serial.print(" g | vitesse = ");  Serial.print(vitesse, 2);
      Serial.print(" m/s ("); Serial.print(vitesse * 3.6, 1); Serial.println(" km/h)");

      afficherImpact(pic);
      sendImpactBLE(pic, force, vitesse, px, py, pz);
    }
  } else {
    // --- Pas d'application : LED eteintes, 3 tapes = veille ---
    if (acc > SEUIL_REVEIL_G && now - derniereTape > TAPE_ANTI_REBOND_MS) {
      if (nbTapes == 0 || now - premiereTape > FENETRE_TAPES_MS) {
        nbTapes = 0;
        premiereTape = now;
      }
      nbTapes++;
      derniereTape = now;
      derniereActivite = now;
      Serial.printf("Tape %d / %d\n", nbTapes, NB_TAPES);
      if (nbTapes >= NB_TAPES) dormir(true);
    }

    // Veille automatique apres INACTIVITE_MS sans application ni tape
    if (INACTIVITE_MS > 0 && now - derniereActivite > INACTIVITE_MS) dormir(true);
  }

  delayMicroseconds(300);   // environ le rythme du capteur (3200 mesures/s)
}
