# Firmware des cibles Foot'Up Connect

Carte : **ESP32-C3 SuperMini** · capteur **ADXL375** (I2C 0x53, SDA GPIO6, SCL GPIO7, INT1 GPIO3) · anneau **WS2812B 24 LED** (GPIO10).

| Dossier | Rôle |
|---|---|
| `footup_cible_v2/` | Firmware actuel des cibles (veille, tapes, parties pilotées par l'appli) |
| `footup_cible_v1/` | Première version, sans veille ni commande de partie |

## Compiler et téléverser

- Arduino IDE, paquet **esp32 by Espressif 4.x**.
- Carte : **ESP32C3 Dev Module** (pas « ESP32 Family Device »).
- Outils → **USB CDC On Boot : Enabled** (moniteur série).
- Bibliothèques : Adafruit NeoPixel, ArduinoJson.
- Avant chaque cible, changer `#define NUMERO_CIBLE "01"` → `"02"`… : la cible s'annonce `FootUp-Cible-01`, `FootUp-Cible-02`… (sauf si elle a été renommée depuis l'application : le nom choisi est gardé en mémoire).
- Si la carte reste en mode téléversement après l'envoi, appuyer sur **RST**.

## Échanges Bluetooth avec l'application (service `0000ff00-…`)

| Caractéristique | Sens | Contenu |
|---|---|---|
| `ff01` | Notify | Impact JSON : `acceleration`, `force`, `vitesse`, `x`, `y`, `z`, `is_impact` |
| `ff02` | Write | `jeu:1` début / `jeu:0` fin de partie · `#RRGGBB:static\|blink\|pulse:0-100` ou `off` : allumer la cible (pendant une partie) · `identifier` : clignote en blanc 3 s · `nom:Texte` : renomme la cible (`FootUp-Texte`, gardé en mémoire, la cible redémarre) |
| `abcd` | Read | Jeton d'appairage (dérivé de l'adresse MAC) |

## Réglages principaux (`footup_cible_v2.ino`)

| Constante | Valeur | Effet |
|---|---|---|
| `SEUIL_G` | 12 g | Seuil d'un tir, compté seulement pendant une partie |
| `ANTI_REBOND` | 500 ms | Écart minimum entre deux tirs (filtre les rebonds) |
| `SEUIL_REVEIL_G` | 8 g | Seuil d'une tape de marche / veille (3 tapes) |
| `INACTIVITE_MS` | 300000 | Veille automatique après 5 min sans application |
| `PUISSANCE_BLE` | 9 dBm | Portée Bluetooth |
