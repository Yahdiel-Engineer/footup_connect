// src/bleService.ts
import { Platform, PermissionsAndroid, Alert } from 'react-native';
import * as Location from 'expo-location';
import api from './api';

// ─── Types ───
export type TargetState = 'available' | 'connecting' | 'connected' | 'disconnected';

export interface BLETarget {
  id: string;
  name: string;
  rssi: number;
  state: TargetState;
  connected: boolean;
  signal: 'Fort' | 'Moyen' | 'Faible';
  battery: number;
  ledColor: string;
  ledMode: string;
  ledBrightness: number;
  isReal: boolean;
  pairingVerified: boolean;
  lastData?: {
    x: number; y: number; z: number;
    force: number; acceleration: number; vitesse: number;
    timestamp: number;
  };
}

// ─── Identifiants Bluetooth : identiques au firmware (Documents/footup_esp32.ino) ───
export const SERVICE_UUID      = '0000ff00-0000-1000-8000-00805f9b34fb';
const CHAR_SENSOR_UUID         = '0000ff01-0000-1000-8000-00805f9b34fb'; // NOTIFY : impacts (JSON)
const CHAR_LED_UUID            = '0000ff02-0000-1000-8000-00805f9b34fb'; // WRITE  : "couleur:mode:luminosité"
const CHAR_PAIRING_UUID        = '0000abcd-0000-1000-8000-00805f9b34fb'; // READ   : jeton d'appairage

/** Impact reçu d'une cible (champs envoyés par sendImpactBLE du firmware). */
export type Impact = {
  targetId: string;
  acceleration: number; // g (au-dessus de 1 g de gravité)
  force: number;        // N
  vitesse: number;      // m/s
  x: number; y: number; z: number;
  timestamp: number;
};

// ─── Diffusion des impacts aux écrans (session, accueil) ───
type ImpactListener = (impact: Impact) => void;
const impactListeners = new Set<ImpactListener>();
export function onImpact(listener: ImpactListener): () => void {
  impactListeners.add(listener);
  return () => { impactListeners.delete(listener); };
}

// base64 <-> texte (les valeurs BLE de react-native-ble-plx sont en base64).
// Le firmware n'échange que de l'ASCII (jeton hexadécimal, JSON, "#RRGGBB:mode:80") : atob/btoa suffisent.
const toBase64 = (s: string) => btoa(s);
const fromBase64 = (b: string) => atob(b);

// ─── BLE Manager ───
let BleManager: any = null;
let isInRealMode = false;

try {
  const blePlx = require('react-native-ble-plx');
  BleManager = new blePlx.BleManager();
  isInRealMode = true;
  console.log('BLE library loaded — mode réel activé');
} catch (e) {
  console.log('BLE library not available (Expo Go mode)');
  isInRealMode = false;
}

// ─── État interne ───
const connectedDevices = new Map<string, BLETarget>();
const dataSubscriptions = new Map<string, any>();
const disconnectSubscriptions = new Map<string, any>();

// ─── Diffusion des changements de cibles aux écrans ───
// L'état des cibles vit ici (et non dans l'écran d'accueil) : un écran rechargé ou remonté
// retrouve ainsi les cibles déjà connectées, et reste prévenu de leurs déconnexions.
type TargetsListener = () => void;
const targetsListeners = new Set<TargetsListener>();
export function onTargetsChanged(listener: TargetsListener): () => void {
  targetsListeners.add(listener);
  return () => { targetsListeners.delete(listener); };
}
function setTarget(id: string, target: BLETarget): void {
  connectedDevices.set(id, target);
  targetsListeners.forEach(l => l());
}

// ─── Utilitaires ───
function rssiToSignal(rssi: number): 'Fort' | 'Moyen' | 'Faible' {
  if (rssi > -60) return 'Fort';
  if (rssi > -75) return 'Moyen';
  return 'Faible';
}

export function isBLEAvailable(): boolean {
  return BleManager !== null && Platform.OS !== 'web';
}

export function isRealMode(): boolean {
  return isInRealMode;
}

// ─── Permissions ───
// iOS : la demande Bluetooth est faite par le système au premier scan (texte dans app.json).
// Android 12+ : BLUETOOTH_SCAN / BLUETOOTH_CONNECT. Android < 12 : la localisation est exigée pour scanner.
export async function requestBLEPermissions(): Promise<boolean> {
  try {
    if (Platform.OS !== 'android') return true;

    if (Platform.Version >= 31) {
      const res = await PermissionsAndroid.requestMultiple([
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_SCAN,
        PermissionsAndroid.PERMISSIONS.BLUETOOTH_CONNECT,
      ]);
      const ok = Object.values(res).every(r => r === PermissionsAndroid.RESULTS.GRANTED);
      if (!ok) Alert.alert('Permission Bluetooth requise', 'Autorise le Bluetooth (appareils à proximité) pour trouver les cibles.');
      return ok;
    }

    const { status } = await Location.requestForegroundPermissionsAsync();
    if (status !== 'granted') {
      Alert.alert('Permission requise', 'Sur cette version d\'Android, la localisation est nécessaire pour scanner les cibles Bluetooth.');
      return false;
    }
    return true;
  } catch (e) {
    console.log('Permission error:', e);
    return false;
  }
}

/** Attend que le Bluetooth du téléphone soit prêt (iOS met parfois une seconde au démarrage). */
async function waitForBluetoothOn(timeoutMs = 6000): Promise<boolean> {
  try {
    if ((await BleManager.state()) === 'PoweredOn') return true;
  } catch {}
  return new Promise(resolve => {
    let done = false;
    const sub = BleManager.onStateChange((state: string) => {
      if (state === 'PoweredOn' && !done) { done = true; sub.remove(); resolve(true); }
    }, true);
    setTimeout(() => { if (!done) { done = true; sub.remove(); resolve(false); } }, timeoutMs);
  });
}

// ─── Vérification du jeton d'appairage par l'API ───
// Première connexion : la cible est enregistrée. Une cible désactivée est refusée.
async function verifyPairingToken(token: string, name: string): Promise<'ok' | 'refused' | 'unchecked'> {
  try {
    await api.post('/targets/pair', { token, name }, { timeout: 20000 });
    return 'ok';
  } catch (e: any) {
    if (e?.response?.status === 403) return 'refused';
    // API injoignable ou table absente : on laisse tester la cible (prototype)
    console.warn('Jeton non vérifié :', e?.response?.data?.detail || e?.message);
    return 'unchecked';
  }
}

// ─── Lecture du jeton d'appairage ───
async function readPairingToken(deviceId: string): Promise<string | null> {
  try {
    const characteristic = await BleManager.readCharacteristicForDevice(deviceId, SERVICE_UUID, CHAR_PAIRING_UUID);
    return characteristic?.value ? fromBase64(characteristic.value) : null;
  } catch (e) {
    console.warn('Impossible de lire le jeton BLE :', e);
    return null;
  }
}

// ─── Scan ───
export async function scanForTargets(
  onTargetFound: (target: BLETarget) => void,
  onScanComplete: () => void,
  durationMs: number = 10000
): Promise<void> {
  const hasPermission = await requestBLEPermissions();

  if (isBLEAvailable() && hasPermission) {
    // Scan BLE réel
    try {
      if (!(await waitForBluetoothOn())) {
        Alert.alert('Bluetooth désactivé', 'Active le Bluetooth du téléphone puis relance le scan.');
        onScanComplete();
        return;
      }
      const foundDevices = new Set<string>();

      BleManager.startDeviceScan(null, { allowDuplicates: false }, (error: any, device: any) => {
        // le nom publicitaire peut être absent sur iOS : on garde alors le nom local
        if (error) {
          console.log('BLE scan error:', error);
          return;
        }
        const deviceName: string | undefined = device?.name || device?.localName;
        if (deviceName && !foundDevices.has(device.id)) {
          // Filtre : nom doit contenir "footup" (insensible à la casse)
          if (deviceName.toLowerCase().includes('footup')) {
            foundDevices.add(device.id);
            const target: BLETarget = {
              id: device.id,
              name: deviceName,
              rssi: device.rssi || -70,
              state: 'available',
              connected: false,
              signal: rssiToSignal(device.rssi || -70),
              battery: 0, // lu lors de la connexion
              ledColor: '#FF1744',
              ledMode: 'static',
              ledBrightness: 100,
              isReal: true,
              pairingVerified: false,
            };
            const known = connectedDevices.get(device.id);
            if (!known || known.state !== 'connected') setTarget(device.id, target);
            onTargetFound(known?.state === 'connected' ? known : target);
          }
        }
      });

      setTimeout(() => {
        BleManager.stopDeviceScan();
        onScanComplete();
      }, durationMs);

    } catch (e) {
      console.log('BLE scan failed:', e);
      // Pas de simulation — scan réel impossible → 0 cibles
      onScanComplete();
    }
  } else {
    // Pas de BLE disponible (Expo Go) → scan immédiat avec 0 résultat
    console.log('BLE non disponible — 0 cible trouvée');
    setTimeout(() => {
      onScanComplete();
    }, 2000); // Simule un délai de scan réaliste
  }
}

// ─── Connexion à une cible spécifique ───
export async function connectToTarget(
  targetId: string,
  sessionId?: string,
  onDataReceived?: (targetId: string, data: any) => void,
  onStateChange?: (targetId: string, state: TargetState) => void
): Promise<boolean> {
  const target = connectedDevices.get(targetId) || { id: targetId, pairingVerified: false, isReal: false } as any;

  onStateChange?.(targetId, 'connecting');

  if (isBLEAvailable() && target.isReal) {
    try {
      // 1. Connexion BLE
      // MTU : par défaut Android ne transporte que 20 octets par notification, or le JSON
      // d'un impact en fait ~150 → on demande 247 octets (iOS négocie seul, l'option est ignorée)
      if (!(await BleManager.isDeviceConnected(targetId).catch(() => false))) {
        await BleManager.connectToDevice(targetId, { requestMTU: 247, timeout: 15000 });
      }
      await BleManager.discoverAllServicesAndCharacteristicsForDevice(targetId);

      // 2. Jeton d'appairage lu sur la cible (prouve que c'est bien un module FootUp)
      const token = await readPairingToken(targetId);
      if (!token) {
        Alert.alert('Connexion refusée', "Impossible de lire le jeton de cette cible. Redémarre l'ESP32 et réessaie.");
        await BleManager.cancelDeviceConnection(targetId).catch(() => {});
        onStateChange?.(targetId, 'disconnected');
        return false;
      }

      // 3. Cible connectée tout de suite (sans attendre l'API, qui peut être en veille sur Render)
      setTarget(targetId, { ...target, state: 'connected', connected: true, pairingVerified: false });
      onStateChange?.(targetId, 'connected');

      // 4. Vraie déconnexion (cible éteinte, hors de portée…)
      disconnectSubscriptions.get(targetId)?.remove?.();
      disconnectSubscriptions.set(targetId, BleManager.onDeviceDisconnected(targetId, () => {
        dataSubscriptions.get(targetId)?.remove?.();
        dataSubscriptions.delete(targetId);
        disconnectSubscriptions.get(targetId)?.remove?.();
        disconnectSubscriptions.delete(targetId);
        const t = connectedDevices.get(targetId);
        if (t) setTarget(targetId, { ...t, state: 'disconnected', connected: false });
        onStateChange?.(targetId, 'disconnected');
      }));

      // 5. Écoute des impacts (notifications BLE)
      startRealDataMonitoring(targetId, onDataReceived);

      // 6. Vérification du jeton par l'API, en arrière-plan : seule une cible refusée est déconnectée
      verifyPairingToken(token, target.name || targetId).then(async verdict => {
        if (verdict === 'refused') {
          Alert.alert('Cible non autorisée', "Cette cible est désactivée dans le système FootUp.");
          await disconnectTarget(targetId, onStateChange);
        } else if (verdict === 'ok') {
          const t = connectedDevices.get(targetId);
          if (t) setTarget(targetId, { ...t, pairingVerified: true });
        }
      });

      return true;

    } catch (e: any) {
      console.log('Connexion BLE échouée:', e);
      await BleManager.cancelDeviceConnection(targetId).catch(() => {});
      Alert.alert(
        'Connexion impossible',
        `${e?.message || e}\n\nVérifie que la cible est allumée et qu'elle n'est pas déjà utilisée par un autre téléphone, puis réessaie.`,
      );
      onStateChange?.(targetId, 'disconnected');
      return false;
    }
  }

  // Expo Go — pas de connexion simulée
  Alert.alert(
    'BLE non disponible',
    'Le Bluetooth n\'est pas disponible dans Expo Go. Utilisez un build natif pour connecter les cibles.',
    [{ text: 'OK' }]
  );
  onStateChange?.(targetId, 'disconnected');
  return false;
}

// ─── Déconnexion ───
export async function disconnectTarget(
  targetId: string,
  onStateChange?: (targetId: string, state: TargetState) => void
): Promise<void> {
  dataSubscriptions.get(targetId)?.remove?.();
  dataSubscriptions.delete(targetId);
  disconnectSubscriptions.get(targetId)?.remove?.();
  disconnectSubscriptions.delete(targetId);

  if (isBLEAvailable()) {
    try { await BleManager.cancelDeviceConnection(targetId); } catch {}
  }

  const target = connectedDevices.get(targetId);
  if (target) {
    setTarget(targetId, { ...target, state: 'disconnected', connected: false });
  }
  onStateChange?.(targetId, 'disconnected');
}

// ─── Données réelles BLE (ESP32 → caractéristique NOTIFY) ───
function startRealDataMonitoring(
  targetId: string,
  onDataReceived?: (targetId: string, data: any) => void,
): void {
  dataSubscriptions.get(targetId)?.remove?.();
  const sub = BleManager.monitorCharacteristicForDevice(
    targetId, SERVICE_UUID, CHAR_SENSOR_UUID,
    (error: any, characteristic: any) => {
      if (error) {
        // la déconnexion réelle est suivie par onDeviceDisconnected ; ici on journalise seulement
        console.log('Écoute des impacts interrompue :', error?.message);
        return;
      }
      if (!characteristic?.value) return;
      try {
        const d = JSON.parse(fromBase64(characteristic.value));
        const impact: Impact = {
          targetId,
          acceleration: Number(d.acceleration) || 0,
          force: Number(d.force) || 0,
          vitesse: Number(d.vitesse) || 0,
          x: Number(d.x) || 0, y: Number(d.y) || 0, z: Number(d.z) || 0,
          timestamp: Date.now(),
        };
        const t = connectedDevices.get(targetId);
        if (t) setTarget(targetId, { ...t, lastData: { ...impact } });
        onDataReceived?.(targetId, impact);
        impactListeners.forEach(l => l(impact));
      } catch (e) {
        console.warn('Trame BLE illisible :', e);
      }
    },
  );
  dataSubscriptions.set(targetId, sub);
}

// ─── Getters ───
export function getConnectedTargets(): BLETarget[] {
  return Array.from(connectedDevices.values()).filter(t => t.state === 'connected');
}

export function getAllDiscoveredTargets(): BLETarget[] {
  return Array.from(connectedDevices.values());
}

// ─── Reprise des cibles déjà connectées ───
// Une cible connectée n'émet plus : un nouveau scan ne la retrouve pas. Après un redémarrage
// de l'application, on récupère donc auprès du téléphone les cibles FootUp encore connectées
// et on se réabonne à leurs impacts (sans les déconnecter).
export async function restoreConnectedTargets(): Promise<BLETarget[]> {
  if (!isBLEAvailable()) return getConnectedTargets();
  try {
    const devices: any[] = await BleManager.connectedDevices([SERVICE_UUID]);
    for (const d of devices) {
      if (connectedDevices.get(d.id)?.state === 'connected') continue;
      const name: string = d.name || d.localName || 'FootUp';
      if (!name.toLowerCase().includes('footup')) continue;
      setTarget(d.id, {
        id: d.id, name, rssi: d.rssi || -60, state: 'available', connected: false,
        signal: rssiToSignal(d.rssi || -60), battery: 0,
        ledColor: '#FF1744', ledMode: 'static', ledBrightness: 100,
        isReal: true, pairingVerified: false,
      });
      await connectToTarget(d.id);   // déjà connectée : se contente de rebrancher l'écoute
    }
  } catch (e) {
    console.log('Reprise des cibles connectées impossible :', e);
  }
  return getConnectedTargets();
}

// ─── LED ───
export async function configureLED(
  targetId: string,
  color: string,
  mode: string,
  brightness: number
): Promise<boolean> {
  const target = connectedDevices.get(targetId);
  if (!target || target.state !== 'connected') return false;

  if (isBLEAvailable() && target.isReal) {
    try {
      // format attendu par LedCallbacks du firmware : "#RRGGBB:mode:0-100"
      await BleManager.writeCharacteristicWithResponseForDevice(
        targetId, SERVICE_UUID, CHAR_LED_UUID, toBase64(`${color}:${mode}:${Math.round(brightness)}`),
      );
    } catch (e) {
      console.warn('Configuration LED non envoyée :', e);
      return false;
    }
  }
  setTarget(targetId, { ...target, ledColor: color, ledMode: mode, ledBrightness: brightness });
  return true;
}

// ─── Partie en cours ───
// Prévient toutes les cibles connectées du début ("jeu:1") ou de la fin ("jeu:0") d'une partie.
// Hors partie, le firmware n'allume pas l'anneau et n'envoie pas les impacts.
// targetIds : cibles qui jouent (les autres restent hors partie : éteintes, frappes ignorées).
export async function setGameMode(active: boolean, targetIds?: string[]): Promise<void> {
  if (!isBLEAvailable()) return;
  const cmd = toBase64(active ? 'jeu:1' : 'jeu:0');
  const targets = getConnectedTargets().filter(t => t.isReal && (!targetIds || targetIds.includes(t.id)));
  await Promise.all(targets.map(async t => {
    try {
      await BleManager.writeCharacteristicWithResponseForDevice(t.id, SERVICE_UUID, CHAR_LED_UUID, cmd);
    } catch (e) {
      console.warn(`Commande de partie non envoyée à ${t.id} :`, e);
    }
  }));
}

// ─── Gestion d'une cible (écran « Mes cibles ») ───
async function sendCommand(targetId: string, text: string): Promise<boolean> {
  const t = connectedDevices.get(targetId);
  if (!isBLEAvailable() || !t?.isReal || t.state !== 'connected') return false;
  try {
    await BleManager.writeCharacteristicWithResponseForDevice(targetId, SERVICE_UUID, CHAR_LED_UUID, toBase64(text));
    return true;
  } catch (e: any) {
    console.warn(`Commande "${text}" non envoyée à ${targetId} :`, e?.message || e);
    return false;
  }
}

/** La cible clignote en blanc pendant 3 s pour la retrouver physiquement. */
export function identifyTarget(targetId: string): Promise<boolean> {
  return sendCommand(targetId, 'identifier');
}

/**
 * Même règle que le firmware : lettres, chiffres, espace, - et _, préfixe « FootUp- »,
 * 20 caractères au total (le nom doit tenir dans l'annonce Bluetooth de 31 octets).
 */
export const TARGET_NAME_MAX = 13;   // caractères après « FootUp- »
export function normalizeTargetName(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9 _-]/g, '').trim();
  if (!clean) return '';
  if (clean.toLowerCase().startsWith('footup')) return clean.slice(0, 20).trim();
  return `FootUp-${clean.slice(0, TARGET_NAME_MAX).trim()}`;
}

/**
 * Renomme la cible : elle garde le nom en mémoire et redémarre pour l'annoncer
 * (la connexion est donc coupée ; il faut la reconnecter depuis l'accueil).
 * Nom vide = retour au nom d'origine (FootUp-Cible-XX).
 */
export async function renameTarget(targetId: string, name: string): Promise<boolean> {
  const t = connectedDevices.get(targetId);
  const ok = await sendCommand(targetId, `nom:${name.replace(/[^A-Za-z0-9 _-]/g, '').slice(0, 30)}`);
  const newName = normalizeTargetName(name);
  if (ok && t && newName) setTarget(targetId, { ...t, name: newName });
  return ok;
}

// ─── Allumage d'une cible pendant une partie (modes Flash, Séquence, Mémoire…) ───
// color = "#RRGGBB" pour allumer, null pour éteindre. Le firmware ignore ces commandes hors partie.
// Les écritures d'une même cible sont mises à la suite : l'ordre allumer / éteindre est respecté.
const lightQueues = new Map<string, Promise<void>>();
export function lightTarget(
  targetId: string,
  color: string | null,
  mode: 'static' | 'blink' | 'pulse' = 'static',
  brightness = 100,
): Promise<void> {
  const t = connectedDevices.get(targetId);
  if (!isBLEAvailable() || !t?.isReal || t.state !== 'connected') return Promise.resolve();
  const cmd = toBase64(color ? `${color}:${mode}:${Math.round(brightness)}` : 'off');
  const previous = lightQueues.get(targetId) ?? Promise.resolve();
  const next = previous.then(() =>
    BleManager.writeCharacteristicWithResponseForDevice(targetId, SERVICE_UUID, CHAR_LED_UUID, cmd)
      .then(() => {})
      .catch((e: any) => console.warn(`Allumage non envoyé à ${targetId} :`, e?.message || e)),
  );
  lightQueues.set(targetId, next);
  return next;
}

// ─── Nettoyage ───
export function destroyBLE(): void {
  dataSubscriptions.forEach(sub => sub?.remove?.());
  dataSubscriptions.clear();
  disconnectSubscriptions.forEach(sub => sub?.remove?.());
  disconnectSubscriptions.clear();
  connectedDevices.clear();

  if (BleManager) {
    try { BleManager.destroy(); } catch {}
  }
}
