// app/(app)/targets.tsx — « Mes cibles » : repérer, renommer, connecter / déconnecter les cibles
import React, { useCallback, useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, TextInput,
  ActivityIndicator, Alert, KeyboardAvoidingView, Platform,
} from 'react-native';
import { useRouter, useFocusEffect } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { COLORS } from '../../src/colors';
import {
  BLETarget, getAllDiscoveredTargets, onTargetsChanged, scanForTargets,
  connectToTarget, disconnectTarget, identifyTarget, renameTarget,
  normalizeTargetName, TARGET_NAME_MAX, restoreConnectedTargets,
} from '../../src/bleService';

const stateLabel = (t: BLETarget) =>
  t.state === 'connected' ? 'Connectée'
  : t.state === 'connecting' ? 'Connexion…'
  : t.state === 'disconnected' ? 'Déconnectée'
  : 'Disponible';

export default function TargetsScreen() {
  const router = useRouter();
  const [targets, setTargets]     = useState<BLETarget[]>(() => getAllDiscoveredTargets());
  const [scanning, setScanning]   = useState(false);
  const [busyId, setBusyId]       = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft]         = useState('');

  const sync = useCallback(() => setTargets(getAllDiscoveredTargets()), []);
  useEffect(() => onTargetsChanged(sync), [sync]);
  useFocusEffect(useCallback(() => { restoreConnectedTargets().then(sync); }, [sync]));

  // connectées d'abord, puis par nom
  const sorted = [...targets].sort((a, b) =>
    Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));

  const handleScan = () => {
    setScanning(true);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    scanForTargets(() => sync(), () => { setScanning(false); sync(); }, 6000);
  };

  const handleIdentify = async (t: BLETarget) => {
    Haptics.selectionAsync();
    const ok = await identifyTarget(t.id);
    if (!ok) Alert.alert('Cible injoignable', 'Reconnecte la cible puis réessaie.');
  };

  const handleConnect = async (t: BLETarget) => {
    setBusyId(t.id);
    const ok = await connectToTarget(t.id);
    if (ok) Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setBusyId(null);
    sync();
  };

  const handleDisconnect = (t: BLETarget) => {
    Alert.alert(`Déconnecter ${t.name} ?`, 'La cible sera libérée et pourra être utilisée par un autre téléphone.', [
      { text: 'Annuler', style: 'cancel' },
      { text: 'Déconnecter', style: 'destructive', onPress: async () => { await disconnectTarget(t.id); sync(); } },
    ]);
  };

  const startRename = (t: BLETarget) => {
    setEditingId(t.id);
    setDraft(t.name.replace(/^FootUp-/i, ''));
  };

  const saveRename = async (t: BLETarget) => {
    const finalName = normalizeTargetName(draft);
    setBusyId(t.id);
    const ok = await renameTarget(t.id, draft);
    setBusyId(null);
    setEditingId(null);
    if (!ok) { Alert.alert('Renommage impossible', 'La cible doit être connectée. Reconnecte-la puis réessaie.'); return; }
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    Alert.alert(
      'Cible renommée',
      `${finalName || "Nom d'origine"} : la cible redémarre pour annoncer son nouveau nom. Reconnecte-la dans quelques secondes.`,
    );
    sync();
  };

  return (
    <SafeAreaView style={s.container} edges={['top', 'bottom']}>
      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn}>
          <Ionicons name="chevron-back" size={24} color="#fff" />
        </TouchableOpacity>
        <Text style={s.title}>MES CIBLES</Text>
        <View style={{ width: 40 }} />
      </View>

      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={s.scroll} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          <Text style={s.intro}>
            Repère une cible (elle clignote en blanc 3 s), renomme-la ou libère-la pour un autre joueur.
          </Text>

          {sorted.length === 0 && !scanning && (
            <View style={s.empty}>
              <Ionicons name="radio-outline" size={32} color="rgba(255,255,255,0.25)" />
              <Text style={s.emptyTxt}>Aucune cible trouvée. Allume tes cibles puis lance une recherche.</Text>
            </View>
          )}

          {sorted.map(t => {
            const isBusy = busyId === t.id;
            const editing = editingId === t.id;
            return (
              <View key={t.id} style={[s.card, t.connected && s.cardOn]}>
                <View style={s.cardTop}>
                  <View style={[s.dot, { backgroundColor: t.connected ? '#1ED760' : 'rgba(255,255,255,0.2)' }]} />
                  <View style={{ flex: 1 }}>
                    <Text style={s.name} numberOfLines={1}>{t.name}</Text>
                    <Text style={s.meta}>
                      {stateLabel(t)} · signal {t.signal.toLowerCase()}{t.pairingVerified ? ' · vérifiée' : ''}
                    </Text>
                    <Text style={s.idTxt} numberOfLines={1}>ID {t.id}</Text>
                  </View>
                  {isBusy && <ActivityIndicator color={COLORS.primary} />}
                </View>

                {editing ? (
                  <View style={s.editBox}>
                    <View style={s.inputRow}>
                      <Text style={s.prefix}>FootUp-</Text>
                      <TextInput
                        style={s.input}
                        value={draft}
                        onChangeText={v => setDraft(v.replace(/[^A-Za-z0-9 _-]/g, ''))}
                        maxLength={TARGET_NAME_MAX}
                        autoFocus
                        placeholder="Cible-01"
                        placeholderTextColor="rgba(255,255,255,0.25)"
                        returnKeyType="done"
                        onSubmitEditing={() => saveRename(t)}
                      />
                    </View>
                    <Text style={s.hint}>Lettres, chiffres, espace, - et _ · laisse vide pour le nom d'origine</Text>
                    <View style={s.actions}>
                      <TouchableOpacity style={s.btn} onPress={() => setEditingId(null)}>
                        <Text style={s.btnTxt}>Annuler</Text>
                      </TouchableOpacity>
                      <TouchableOpacity style={[s.btn, s.btnPrimary]} onPress={() => saveRename(t)} disabled={isBusy}>
                        <Ionicons name="checkmark" size={15} color="#fff" />
                        <Text style={[s.btnTxt, { color: '#fff' }]}>Enregistrer</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ) : t.connected ? (
                  <View style={s.actions}>
                    <TouchableOpacity style={s.btn} onPress={() => handleIdentify(t)}>
                      <Ionicons name="flashlight-outline" size={15} color="#fff" />
                      <Text style={s.btnTxt}>Repérer</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.btn} onPress={() => startRename(t)}>
                      <Ionicons name="create-outline" size={15} color="#fff" />
                      <Text style={s.btnTxt}>Renommer</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={[s.btn, s.btnDanger]} onPress={() => handleDisconnect(t)}>
                      <Ionicons name="close-circle-outline" size={15} color="#FF5252" />
                      <Text style={[s.btnTxt, { color: '#FF5252' }]}>Déconnecter</Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  <View style={s.actions}>
                    <TouchableOpacity style={[s.btn, s.btnPrimary]} onPress={() => handleConnect(t)} disabled={isBusy}>
                      <Ionicons name="bluetooth" size={15} color="#fff" />
                      <Text style={[s.btnTxt, { color: '#fff' }]}>Connecter</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>
            );
          })}
        </ScrollView>
      </KeyboardAvoidingView>

      <View style={s.bottom}>
        <TouchableOpacity style={[s.scanBtn, scanning && { opacity: 0.6 }]} onPress={handleScan} disabled={scanning} activeOpacity={0.85}>
          {scanning ? <ActivityIndicator color="#fff" /> : <Ionicons name="search-outline" size={18} color="#fff" />}
          <Text style={s.scanTxt}>{scanning ? 'Recherche…' : 'Rechercher des cibles'}</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },
  header:    { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 14, borderBottomWidth: 1, borderBottomColor: 'rgba(255,255,255,0.06)' },
  backBtn:   { width: 40, height: 40, justifyContent: 'center' },
  title:     { color: '#fff', fontSize: 14, fontWeight: '900', letterSpacing: 2 },
  scroll:    { padding: 16, paddingBottom: 40, gap: 12 },
  intro:     { color: 'rgba(255,255,255,0.4)', fontSize: 13, lineHeight: 19, marginBottom: 4 },
  empty:     { alignItems: 'center', gap: 10, paddingVertical: 40 },
  emptyTxt:  { color: 'rgba(255,255,255,0.35)', fontSize: 13, textAlign: 'center', paddingHorizontal: 30 },
  card:      { backgroundColor: '#141414', borderRadius: 18, borderWidth: 1, borderColor: 'rgba(255,255,255,0.07)', padding: 14, gap: 12 },
  cardOn:    { borderColor: 'rgba(30,215,96,0.25)' },
  cardTop:   { flexDirection: 'row', alignItems: 'center', gap: 12 },
  dot:       { width: 10, height: 10, borderRadius: 5 },
  name:      { color: '#fff', fontSize: 16, fontWeight: '800' },
  meta:      { color: 'rgba(255,255,255,0.45)', fontSize: 12, marginTop: 2 },
  idTxt:     { color: 'rgba(255,255,255,0.2)', fontSize: 10, marginTop: 2 },
  actions:   { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  btn:       { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.07)' },
  btnPrimary:{ backgroundColor: COLORS.primary },
  btnDanger: { backgroundColor: 'rgba(255,82,82,0.1)', borderWidth: 0.5, borderColor: 'rgba(255,82,82,0.35)' },
  btnTxt:    { color: '#fff', fontSize: 12, fontWeight: '800' },
  editBox:   { gap: 8 },
  inputRow:  { flexDirection: 'row', alignItems: 'center', backgroundColor: '#0B0B0B', borderRadius: 12, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)', paddingHorizontal: 12 },
  prefix:    { color: 'rgba(255,255,255,0.4)', fontSize: 15, fontWeight: '700' },
  input:     { flex: 1, color: '#fff', fontSize: 15, fontWeight: '700', paddingVertical: 10 },
  hint:      { color: 'rgba(255,255,255,0.3)', fontSize: 11 },
  bottom:    { padding: 16, borderTopWidth: 0.5, borderTopColor: 'rgba(255,255,255,0.06)' },
  scanBtn:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, backgroundColor: COLORS.primary, borderRadius: 14, paddingVertical: 15 },
  scanTxt:   { color: '#fff', fontSize: 14, fontWeight: '800', letterSpacing: 0.5 },
});
