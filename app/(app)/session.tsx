/**
 * session.tsx
 *
 * EMPLACEMENT : app/(app)/session.tsx
 * (PAS dans (tabs)/training/ — ce dossier doit être supprimé)
 *
 * INTÉGRATION BLE :
 *   Quand l'ESP32 détecte un impact, il envoie via BLE :
 *     { force_g: number, timestamp_ms: number }
 *   Il suffit d'appeler registerHit(force_g, timestamp_ms) depuis ton module BLE.
 *
 * APRÈS SESSION :
 *   Les données sont envoyées à l'API via api.post('/sessions', { ... })
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, Animated,
  ScrollView,
} from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import { COLORS } from '../../src/colors';
import api from '../../src/api';
import { updateChallengesAfterSession } from '../../src/challengeTracker';
import { BLETarget, getConnectedTargets, onImpact, setGameMode, identifyTarget } from '../../src/bleService';
import { GameEngine, LEVELS, Level, modeDuration } from '../../src/gameEngine';

// ─── Helpers ──────────────────────────────────────────────
const rgba = (hex: string, a: number) => {
  try {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r},${g},${b},${a})`;
  } catch { return `rgba(30,215,96,${a})`; }
};

const fmt = (ms: number) => ms > 0 ? `${ms}ms` : '—';
const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const fmtDuration = (s: number) => s < 60 ? `${s} s` : s % 60 === 0 ? `${s / 60} min` : `${Math.floor(s / 60)} min ${s % 60}`;

// Durées par mode et par niveau : voir MODE_CONFIG dans src/gameEngine.ts

// ─── Calcul du score ──────────────────────────────────────
// Basé sur ce qu'on peut RÉELLEMENT mesurer via l'accéléromètre :
//   - Force de l'impact (g)
//   - Temps de réaction (ms entre deux impacts)
//   - Combo (enchaînement)
// PAS de précision, PAS de ratés (non détectables sans cible intelligente)
function computePoints(forceG: number, reactionMs: number, combo: number, isComboMode: boolean): number {
  const base      = 100;
  const forceMult = forceG >= 20 ? 1.8 : forceG >= 15 ? 1.5 : forceG >= 10 ? 1.2 : 1.0;
  const speedMult = reactionMs > 0 && reactionMs < 300 ? 2.0
    : reactionMs < 500 ? 1.6
    : reactionMs < 800 ? 1.3
    : 1.0;
  const comboMult = isComboMode ? Math.min(1 + (combo - 1) * 0.5, 3.0) : 1.0;
  return Math.round(base * forceMult * speedMult * comboMult);
}

// ─── Types ────────────────────────────────────────────────
type Phase = 'waiting' | 'countdown' | 'playing' | 'finished';

interface HitRecord {
  timestamp: number;
  force_g:   number;
  reaction:  number;
  points:    number;
}

// ══════════════════════════════════════════════════════════
export default function SessionScreen() {
  const router = useRouter();
  const p = useLocalSearchParams<{
    slug: string; name: string; color: string;
    icon: string; description: string; difficulty: string; min_targets: string;
  }>();

  const color      = p.color || COLORS.primary;
  const slug       = p.slug  || 'flash';
  const [level, setLevel] = useState<Level>('normal');
  const totalTime  = modeDuration(slug, level);
  const isSurvival = slug === 'survival';
  const isCombo    = slug === 'combo-king';

  // ── États ───────────────────────────────────────────────
  const [instruction, setInstruction] = useState<{ text: string; sub?: string }>({ text: 'Prépare-toi…' });
  const [feedback,    setFeedback]    = useState<{ text: string; good: boolean } | null>(null);
  const [misses,      setMisses]      = useState(0);
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startedAt     = useRef<number>(0);
  const [phase,     setPhase]     = useState<Phase>('waiting');
  const [countdown, setCountdown] = useState(3);
  const [timeLeft,  setTimeLeft]  = useState(totalTime);
  const [score,     setScore]     = useState(0);
  const [hits,      setHits]      = useState<HitRecord[]>([]);
  const [combo,     setCombo]     = useState(0);
  const [maxCombo,  setMaxCombo]  = useState(0);
  const [lives,     setLives]     = useState(3);
  const [saving,              setSaving]              = useState(false);
  const [savedSessionId,      setSavedSessionId]      = useState<string | null>(null);
  const [completedChallenges, setCompletedChallenges] = useState<string[]>([]);

  // ── Cibles : le mode exige au moins `required` cibles ; on choisit celles qui jouent ──
  const required = Math.max(1, parseInt(p.min_targets || '1', 10) || 1);
  const [connected, setConnected] = useState<BLETarget[]>(() => getConnectedTargets());
  // par défaut toutes les cibles connectées jouent ; une cible qui se connecte ensuite est ajoutée
  const [selected, setSelected] = useState<string[]>(() => getConnectedTargets().map(t => t.id));
  const knownIds = useRef<string[]>(getConnectedTargets().map(t => t.id));
  const connectedCount = connected.length;
  const playing = selected.filter(id => connected.some(t => t.id === id));
  const bleOk = playing.length >= required;

  useEffect(() => {
    if (phase !== 'waiting' && phase !== 'finished') return;
    const refresh = () => {
      const list = getConnectedTargets();
      const ids = list.map(t => t.id);
      setConnected(list);
      setSelected(prev => [
        ...prev.filter(id => ids.includes(id)),
        ...ids.filter(id => !knownIds.current.includes(id)),
      ]);
      knownIds.current = ids;
    };
    refresh();
    const id = setInterval(refresh, 2000);
    return () => clearInterval(id);
  }, [phase]);

  const toggleTarget = (id: string) => {
    Haptics.selectionAsync();
    setSelected(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  };

  const startIfReady = () => {
    const ids = getConnectedTargets().map(t => t.id);
    if (selected.filter(id => ids.includes(id)).length < required) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      return false;
    }
    return true;
  };

  // ── Animations ──────────────────────────────────────────
  const scoreAnim = useRef(new Animated.Value(1)).current;
  const hitAnim   = useRef(new Animated.Value(1)).current;
  const countAnim = useRef(new Animated.Value(1)).current;
  const timerRef  = useRef<ReturnType<typeof setInterval> | null>(null);
  const countRef  = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastHit   = useRef<number>(0);

  const pop = (a: Animated.Value) => {
    a.setValue(0.4);
    Animated.spring(a, { toValue: 1, useNativeDriver: true, damping: 5, stiffness: 280 }).start();
  };

  // ── Countdown ───────────────────────────────────────────
  useEffect(() => {
    if (phase !== 'countdown') return;
    let c = 3; setCountdown(c);
    countRef.current = setInterval(() => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
      pop(countAnim); c--;
      if (c <= 0) {
        clearInterval(countRef.current!);
        lastHit.current = Date.now();
        startedAt.current = Date.now();
        setPhase('playing');
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } else { setCountdown(c); }
    }, 1000);
    return () => clearInterval(countRef.current!);
  }, [phase]);

  // ── Timer ────────────────────────────────────────────────
  useEffect(() => {
    if (phase !== 'playing' || totalTime === 0) return;
    setTimeLeft(totalTime);
    timerRef.current = setInterval(() => {
      setTimeLeft(t => {
        if (t <= 1) { clearInterval(timerRef.current!); endSession(); return 0; }
        return t - 1;
      });
    }, 1000);
    return () => clearInterval(timerRef.current!);
  }, [phase]);

  // ── Fin de session ───────────────────────────────────────
  const endSession = useCallback(() => {
    clearInterval(timerRef.current!);
    setPhase('finished');
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  }, []);

  // ── Message court sous la consigne (bonne frappe, raté, bonus) ──
  const showFeedback = (text: string, good: boolean) => {
    setFeedback({ text, good });
    if (feedbackTimer.current) clearTimeout(feedbackTimer.current);
    feedbackTimer.current = setTimeout(() => setFeedback(null), 1200);
  };

  // ── Bonne frappe validée par le moteur de jeu ────────────
  // forceG : force mesurée par l'ADXL375 · reaction : temps depuis l'allumage de la cible
  const registerHit = (forceG: number, reaction: number, fixedPoints?: number) => {
    const now = Date.now();
    lastHit.current = now;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
    pop(scoreAnim);
    pop(hitAnim);

    setCombo(c => {
      const nc  = c + 1;
      const pts = fixedPoints ?? computePoints(forceG, reaction, nc, isCombo);
      setMaxCombo(m => Math.max(m, nc));
      setScore(s => s + pts);
      setHits(h => [...h, { timestamp: now, force_g: forceG, reaction, points: pts }]);
      return nc;
    });
    showFeedback(`+ ${forceG.toFixed(0)} g`, true);
  };

  const registerMiss = (label: string, penalty = 0) => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    setCombo(0);
    setMisses(m => m + 1);
    if (penalty) setScore(s => Math.max(0, s - penalty));
    showFeedback(penalty ? `${label} −${penalty}` : label, false);
  };

  const registerBonus = (points: number, label: string) => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    pop(scoreAnim);
    setScore(s => s + points);
    showFeedback(`${label} +${points}`, true);
  };

  // Le moteur appelle toujours la version à jour des fonctions de l'écran
  const engineCb = useRef({ registerHit, registerMiss, registerBonus, lostLife: () => {}, setInstruction });

  // ── Partie : prévenir les cibles, lancer le moteur, lui passer les impacts ──
  useEffect(() => {
    if (phase !== 'playing') return;
    // seules les cibles choisies jouent ; les autres restent éteintes et leurs frappes sont ignorées
    const targets = getConnectedTargets().map(t => t.id).filter(id => selected.includes(id));
    const engine = new GameEngine(slug, level, targets, {
      onHit:         (f, r, pts) => engineCb.current.registerHit(f, r, pts),
      onMiss:        (label, penalty) => engineCb.current.registerMiss(label, penalty),
      onBonus:       (pts, label) => engineCb.current.registerBonus(pts, label),
      onLifeLost:    () => engineCb.current.lostLife(),
      onInstruction: (text, sub) => engineCb.current.setInstruction({ text, sub }),
    });
    let alive = true;
    // les cibles n'acceptent les allumages qu'après "jeu:1"
    setGameMode(true, targets).then(() => { if (alive) engine.start(); });
    const unsubscribe = onImpact(impact => engine.handleImpact(impact));
    return () => {
      alive = false;
      unsubscribe();
      engine.stop();
      setGameMode(false);                     // fin de partie, ou sortie de l'écran
    };
  }, [phase]);

  // ── Vie perdue (mode Survie) ─────────────────────────────
  // Appelée par le moteur quand une cible allumée expire
  const lostLife = useCallback(() => {
    if (phase !== 'playing' || !isSurvival) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
    setCombo(0);
    setLives(l => { const nl = l - 1; if (nl <= 0) endSession(); return Math.max(nl, 0); });
  }, [phase, isSurvival, endSession]);
  engineCb.current = { registerHit, registerMiss, registerBonus, lostLife, setInstruction };

  // ── Sauvegarder en BDD + mettre à jour les défis ─────────
  const saveSession = async () => {
    setSaving(true);

    const hitsArr = hits; // snapshot
    const sessionData = {
      slug,
      mode:          slug,
      score,
      total_hits:    hitsArr.length,
      max_combo:     maxCombo,
      avg_force_g:   hitsArr.length ? parseFloat((hitsArr.reduce((a, b) => a + b.force_g, 0) / hitsArr.length).toFixed(2)) : 0,
      max_force_g:   hitsArr.length ? parseFloat(Math.max(...hitsArr.map(h => h.force_g)).toFixed(2)) : 0,
      avg_reaction:  hitsArr.length ? Math.round(hitsArr.filter(h => h.reaction > 0).reduce((a, b) => a + b.reaction, 0) / hitsArr.length) : 0,
      duration_s:    totalTime > 0 ? totalTime - timeLeft : Math.round((Date.now() - startedAt.current) / 1000),
      xp_earned:     Math.round(score / 10 + hitsArr.length * 5),
      lives_lost:    isSurvival ? 3 - lives : 0,
    };

    try {
      // 1. Sauvegarder la session en BDD
      const res = await api.post('/sessions', sessionData);
      setSavedSessionId(res.data?.session_id ? String(res.data.session_id) : null);
    } catch (e) {
      console.warn('Erreur sauvegarde session:', e);
    }

    try {
      // 2. Mettre à jour la progression des défis
      const { newlyCompleted } = await updateChallengesAfterSession(sessionData);
      if (newlyCompleted.length > 0) {
        setCompletedChallenges(newlyCompleted);
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } catch (e) {
      console.warn('Erreur challenge tracker:', e);
    }

    setSaving(false);
  };

  useEffect(() => {
    if (phase === 'finished') saveSession();
  }, [phase]);

  // ── Calculs résultats ────────────────────────────────────
  const totalHits   = hits.length;
  const maxForce    = totalHits ? Math.max(...hits.map(h => h.force_g)) : 0;
  const avgForce    = totalHits ? hits.reduce((a, b) => a + b.force_g, 0) / totalHits : 0;
  const reactions   = hits.filter(h => h.reaction > 0).map(h => h.reaction);
  const avgReaction = reactions.length ? Math.round(reactions.reduce((a, b) => a + b, 0) / reactions.length) : 0;
  const minReaction = reactions.length ? Math.min(...reactions) : 0;
  const xpEarned    = Math.round(score / 10 + totalHits * 5);
  const timerPct    = totalTime > 0 ? timeLeft / totalTime : 1;

  // ── Grade ────────────────────────────────────────────────
  const grade = totalHits === 0 ? 'C'
    : maxCombo >= 15 && avgReaction < 350 ? 'S'
    : maxCombo >= 8  || avgReaction < 500 ? 'A'
    : totalHits >= 10 ? 'B' : 'C';
  const gradeCol = grade === 'S' ? '#FFD700' : grade === 'A' ? '#1ED760' : grade === 'B' ? color : 'rgba(255,255,255,0.3)';

  // Durée affichée avant de lancer : suit le niveau choisi
  useEffect(() => { if (phase === 'waiting') setTimeLeft(totalTime); }, [totalTime, phase]);

  const resetReplay = () => {
    if (!startIfReady()) return;
    setScore(0); setHits([]); setCombo(0); setMaxCombo(0); setLives(3); setTimeLeft(totalTime);
    setMisses(0); setFeedback(null); setInstruction({ text: 'Prépare-toi…' });
    lastHit.current = 0; setSaving(false); setSavedSessionId(null);
    setPhase('countdown');
  };

  // ══════════════════════════════════════════
  // VUE : EN ATTENTE / CONNEXION
  // ══════════════════════════════════════════
  if (phase === 'waiting') return (
    <SafeAreaView style={s.container}>
      {/* Header */}
      <View style={s.topBar}>
        <TouchableOpacity style={s.backBtn} onPress={() => router.back()}>
          <Ionicons name="chevron-back" size={22} color="rgba(255,255,255,0.6)" />
        </TouchableOpacity>
        <View style={[s.modeChip, { backgroundColor: rgba(color, 0.15), borderColor: rgba(color, 0.35) }]}>
          <Ionicons name={p.icon as any} size={16} color={color} />
          <Text style={[s.modeChipTxt, { color }]}>{p.name}</Text>
        </View>
        <View style={{ width: 40 }} />
      </View>

      {/* Infos mode */}
      <ScrollView style={{ flex: 1 }} contentContainerStyle={s.waitingBody} showsVerticalScrollIndicator={false}>
        <View style={[s.bigIcon, { backgroundColor: rgba(color, 0.1), borderColor: rgba(color, 0.3) }]}>
          <Ionicons name={p.icon as any} size={56} color={color} />
        </View>
        <Text style={s.waitingTitle}>{p.name}</Text>
        <Text style={s.waitingDesc}>{p.description}</Text>

        <View style={s.metaRow}>
          {totalTime > 0 && <View style={s.chip}><Ionicons name="timer-outline" size={13} color={COLORS.textSecondary} /><Text style={s.chipTxt}>{fmtDuration(totalTime)}</Text></View>}
          {isSurvival && <View style={s.chip}><Ionicons name="heart-outline" size={13} color="#E91E63" /><Text style={[s.chipTxt, { color: '#E91E63' }]}>3 vies</Text></View>}
          <View style={s.chip}>
            <View style={s.diffRow}>
              {[1,2,3,4,5].map(i => <View key={i} style={[s.diffDot, { backgroundColor: i <= parseInt(p.difficulty) ? color : 'rgba(255,255,255,0.1)' }]} />)}
            </View>
          </View>
        </View>

        {/* Niveau : change la durée et le rythme */}
        <View style={s.levelRow}>
          {LEVELS.map(lv => {
            const active = lv.id === level;
            const d = modeDuration(slug, lv.id);
            return (
              <TouchableOpacity
                key={lv.id}
                style={[s.levelBtn, active && { backgroundColor: rgba(color, 0.2), borderColor: color }]}
                onPress={() => { Haptics.selectionAsync(); setLevel(lv.id); }}
                activeOpacity={0.8}
              >
                <Text style={[s.levelTxt, active && { color }]}>{lv.label}</Text>
                <Text style={s.levelSub}>{d > 0 ? fmtDuration(d) : '3 vies'}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {/* Système de score */}
        <View style={s.scoreCard}>
          <Text style={s.scoreCardTitle}>SCORE EN TEMPS RÉEL</Text>
          <View style={s.scoreRow}><Ionicons name="flash" size={14} color="#FFB700" /><Text style={s.scoreRowTxt}>Vitesse → réaction rapide = +points</Text></View>
          <View style={s.scoreRow}><Ionicons name="fitness" size={14} color="#E040FB" /><Text style={s.scoreRowTxt}>Force → frappe forte = +points</Text></View>
          {isCombo && <View style={s.scoreRow}><Ionicons name="flame" size={14} color="#FF9800" /><Text style={s.scoreRowTxt}>Combo → enchaînement = jusqu'à ×3</Text></View>}
        </View>
      </ScrollView>

      {/* Statut BLE */}
      <View style={[s.bleCard, { borderColor: bleOk ? 'rgba(30,215,96,0.3)' : rgba(color, 0.3) }]}>
        <View style={[s.bleDot, { backgroundColor: bleOk ? '#1ED760' : '#FF6D00' }]} />
        <View style={{ flex: 1 }}>
          <Text style={[s.bleTitle, { color: bleOk ? '#1ED760' : '#FF6D00' }]}>
            {connectedCount > required
              ? `${playing.length} cible${playing.length > 1 ? 's' : ''} choisie${playing.length > 1 ? 's' : ''} sur ${connectedCount}`
              : `${connectedCount}/${required} cible${required > 1 ? 's' : ''} connectée${required > 1 ? 's' : ''}`}
          </Text>
          <Text style={s.bleSub}>
            {bleOk
              ? 'Les impacts seront détectés automatiquement'
              : connectedCount >= required
                ? `Choisis au moins ${required} cible${required > 1 ? 's' : ''} pour ce mode.`
                : `Ce mode demande au moins ${required} cible${required > 1 ? 's' : ''}. Connecte-${required > 1 ? 'les' : 'la'} depuis l'accueil.`}
          </Text>
        </View>
        {connectedCount < required && (
          <TouchableOpacity style={[s.connectBtn, { borderColor: rgba(color, 0.5) }]} onPress={() => router.push('/(app)/(tabs)')}>
            <Text style={[s.connectBtnTxt, { color }]}>Connecter</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* Choix des cibles : seulement s'il y a plus de cibles connectées que nécessaire */}
      {connectedCount > required && (
        <View style={s.pickCard}>
          <Text style={s.pickTitle}>CIBLES UTILISÉES</Text>
          {connected.map(t => {
            const on = selected.includes(t.id);
            return (
              <View key={t.id} style={s.pickRow}>
                <TouchableOpacity style={s.pickMain} onPress={() => toggleTarget(t.id)} activeOpacity={0.7}>
                  <Ionicons name={on ? 'checkbox' : 'square-outline'} size={22} color={on ? color : 'rgba(255,255,255,0.35)'} />
                  <Text style={[s.pickName, !on && { color: 'rgba(255,255,255,0.4)' }]} numberOfLines={1}>{t.name}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={s.identifyBtn}
                  onPress={() => { Haptics.selectionAsync(); identifyTarget(t.id); }}
                  accessibilityLabel={`Faire clignoter ${t.name}`}
                >
                  <Ionicons name="flashlight-outline" size={14} color="rgba(255,255,255,0.6)" />
                  <Text style={s.identifyTxt}>Repérer</Text>
                </TouchableOpacity>
              </View>
            );
          })}
        </View>
      )}

      {/* Bouton lancer */}
      <TouchableOpacity
        style={[s.launchBtn, { backgroundColor: bleOk ? color : '#222' }]}
        onPress={() => { if (startIfReady()) setPhase('countdown'); }}
        activeOpacity={0.85}
      >
        <Ionicons name={bleOk ? 'play' : 'lock-closed'} size={22} color={bleOk ? '#fff' : 'rgba(255,255,255,0.4)'} />
        <Text style={[s.launchBtnTxt, !bleOk && { color: 'rgba(255,255,255,0.4)' }]}>
          {bleOk ? 'LANCER' : `${required - playing.length} CIBLE${required - playing.length > 1 ? 'S' : ''} MANQUANTE${required - playing.length > 1 ? 'S' : ''}`}
        </Text>
      </TouchableOpacity>
    </SafeAreaView>
  );

  // ══════════════════════════════════════════
  // VUE : COUNTDOWN
  // ══════════════════════════════════════════
  if (phase === 'countdown') return (
    <View style={[s.container, s.center]}>
      <Animated.Text style={[s.countNum, { color, transform: [{ scale: countAnim }] }]}>
        {countdown}
      </Animated.Text>
      <Text style={s.countSub}>GO !</Text>
    </View>
  );

  // ══════════════════════════════════════════
  // VUE : JEU EN COURS
  // ══════════════════════════════════════════
  if (phase === 'playing') return (
    <SafeAreaView style={s.container}>
      {/* Header jeu */}
      <View style={s.gameTop}>
        <TouchableOpacity style={s.stopBtn} onPress={endSession}>
          <Ionicons name="stop" size={16} color="#fff" />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          {isSurvival
            ? <View style={s.livesRow}>{[1,2,3].map(i => <Ionicons key={i} name={i <= lives ? 'heart' : 'heart-outline'} size={24} color="#E91E63" />)}</View>
            : <>
                <View style={s.timerRow}>
                  <Ionicons name="timer-outline" size={14} color={color} />
                  <Text style={[s.timerTxt, { color }]}>{fmtTime(timeLeft)}</Text>
                </View>
                <View style={s.timerTrack}><View style={[s.timerFill, { width: `${timerPct * 100}%`, backgroundColor: color }]} /></View>
              </>
          }
        </View>
        {/* BLE indicator */}
        <View style={[s.bleMini, { backgroundColor: bleOk ? 'rgba(30,215,96,0.15)' : 'rgba(255,109,0,0.15)' }]}>
          <View style={[s.bleMiniDot, { backgroundColor: bleOk ? '#1ED760' : '#FF6D00' }]} />
        </View>
      </View>

      {/* Score */}
      <View style={s.scoreArea}>
        <Text style={s.scoreLbl}>SCORE</Text>
        <Animated.Text style={[s.scoreBig, { transform: [{ scale: scoreAnim }] }]}>
          {score.toLocaleString()}
        </Animated.Text>
        {combo >= 2 && (
          <View style={[s.comboPill, { backgroundColor: rgba(color, 0.18) }]}>
            <Ionicons name="flame" size={13} color={color} />
            <Text style={[s.comboTxt, { color }]}>COMBO ×{combo}</Text>
          </View>
        )}
      </View>

      {/* 3 métriques principales */}
      <View style={s.metricsRow}>
        {/* Nombre de tirs */}
        <View style={s.metricCard}>
          <View style={[s.metricIcon, { backgroundColor: rgba('#1ED760', 0.12) }]}>
            <Ionicons name="flash" size={18} color="#1ED760" />
          </View>
          <Animated.Text style={[s.metricBig, { color: '#1ED760', transform: [{ scale: hitAnim }] }]}>
            {totalHits}
          </Animated.Text>
          <Text style={s.metricLbl}>TIRS</Text>
        </View>

        {/* Force */}
        <View style={[s.metricCard, s.metricCardCenter, { borderColor: rgba(color, 0.15) }]}>
          <View style={[s.metricIcon, { backgroundColor: rgba('#E040FB', 0.12) }]}>
            <Ionicons name="fitness" size={18} color="#E040FB" />
          </View>
          <Text style={[s.metricBig, { color: '#E040FB' }]}>
            {maxForce > 0 ? `${maxForce.toFixed(1)}g` : '—'}
          </Text>
          <Text style={s.metricLbl}>FORCE MAX</Text>
        </View>

        {/* Vitesse */}
        <View style={s.metricCard}>
          <View style={[s.metricIcon, { backgroundColor: rgba('#FFB700', 0.12) }]}>
            <Ionicons name="speedometer" size={18} color="#FFB700" />
          </View>
          <Text style={[s.metricBig, { color: '#FFB700' }]}>
            {avgReaction > 0 ? `${avgReaction}` : '—'}
          </Text>
          <Text style={s.metricLbl}>{avgReaction > 0 ? 'MS MOY.' : 'VITESSE'}</Text>
        </View>
      </View>

      {/* Zone centrale — consigne du mode + retour sur la dernière frappe */}
      <View style={[s.centerZone, { borderColor: rgba(color, 0.2) }]}>
        <Text style={[s.instrTxt, { color }]}>{instruction.text}</Text>
        {!!instruction.sub && <Text style={s.instrSub}>{instruction.sub}</Text>}
        {feedback && (
          <Text style={[s.feedbackTxt, { color: feedback.good ? '#1ED760' : '#FF5252' }]}>{feedback.text}</Text>
        )}
        {totalHits > 0 && (
          <Text style={s.lastHitReact}>
            Dernière frappe : {hits[hits.length - 1]?.force_g.toFixed(1)} g
            {hits[hits.length - 1]?.reaction > 0 ? ` · ${hits[hits.length - 1]?.reaction} ms` : ''}
          </Text>
        )}
      </View>

      {/* Combo et ratés en bas */}
      <View style={s.bottomRow}>
        <View style={s.bottomStat}>
          <Ionicons name="flame-outline" size={14} color="rgba(255,255,255,0.3)" />
          <Text style={s.bottomStatTxt}>Meilleur combo : <Text style={{ color: '#FF9800' }}>×{maxCombo}</Text></Text>
          <Text style={s.bottomStatTxt}>   Ratés : <Text style={{ color: '#FF5252' }}>{misses}</Text></Text>
        </View>
      </View>
    </SafeAreaView>
  );

  // ══════════════════════════════════════════
  // VUE : RÉSULTATS
  // ══════════════════════════════════════════
  return (
    <SafeAreaView style={s.container}>
      <ScrollView contentContainerStyle={s.resultScroll} showsVerticalScrollIndicator={false}>

        {/* Grade + score */}
        <View style={s.resultTop}>
          <View style={[s.gradeCircle, { borderColor: gradeCol, backgroundColor: rgba(gradeCol, 0.1) }]}>
            <Text style={[s.gradeTxt, { color: gradeCol }]}>{grade}</Text>
          </View>
          <Text style={[s.resultScore, { color }]}>{score.toLocaleString()}</Text>
          <Text style={s.resultScoreLbl}>POINTS</Text>
          <View style={s.xpRow}>
            <Ionicons name="star" size={14} color="#FFD600" />
            <Text style={s.xpTxt}>+{xpEarned} XP {saving ? '(sauvegarde…)' : '✓'}</Text>
          </View>
        </View>

        {/* Défis complétés pendant cette session */}
        {completedChallenges.length > 0 && (
          <View style={s.challengesBanner}>
            <View style={s.challengesBannerHeader}>
              <Ionicons name="trophy" size={16} color="#FFD600" />
              <Text style={s.challengesBannerTitle}>
                {completedChallenges.length === 1 ? 'Défi complété !' : `${completedChallenges.length} défis complétés !`}
              </Text>
            </View>
            {completedChallenges.map((title, i) => (
              <View key={i} style={s.challengeItem}>
                <Ionicons name="checkmark-circle" size={14} color="#1ED760" />
                <Text style={s.challengeItemTxt}>{title}</Text>
              </View>
            ))}
          </View>
        )}

        {/* 4 stats principales */}
        <View style={s.statGrid}>
          <View style={s.statBox}>
            <Ionicons name="flash" size={22} color="#1ED760" />
            <Text style={[s.statBig, { color: '#1ED760' }]}>{totalHits}</Text>
            <Text style={s.statLbl}>Tirs enregistrés</Text>
          </View>
          <View style={s.statBox}>
            <Ionicons name="fitness" size={22} color="#E040FB" />
            <Text style={[s.statBig, { color: '#E040FB' }]}>{maxForce > 0 ? `${maxForce.toFixed(1)}g` : '—'}</Text>
            <Text style={s.statLbl}>Force maximale</Text>
          </View>
          <View style={s.statBox}>
            <Ionicons name="speedometer" size={22} color="#FFB700" />
            <Text style={[s.statBig, { color: '#FFB700' }]}>{avgReaction > 0 ? `${avgReaction}ms` : '—'}</Text>
            <Text style={s.statLbl}>Réaction moyenne</Text>
          </View>
          <View style={s.statBox}>
            <Ionicons name="flame" size={22} color="#FF9800" />
            <Text style={[s.statBig, { color: '#FF9800' }]}>×{maxCombo}</Text>
            <Text style={s.statLbl}>Meilleur combo</Text>
          </View>
        </View>

        {/* Stats détaillées */}
        {totalHits > 0 && (
          <View style={s.detailCard}>
            <Text style={s.detailTitle}>DÉTAILS</Text>
            {[
              { lbl: 'Force moyenne',       val: `${avgForce.toFixed(1)}g`,         icon: 'analytics-outline', col: '#E040FB' },
              { lbl: 'Meilleure réaction',  val: minReaction > 0 ? `${minReaction}ms` : '—', icon: 'flash-outline', col: '#FFB700' },
              { lbl: 'Cadence',             val: totalHits > 0 && totalTime > 0 ? `${(totalHits / (totalTime / 60)).toFixed(1)} tirs/min` : '—', icon: 'timer-outline', col: '#448AFF' },
            ].map(d => (
              <View key={d.lbl} style={s.detailRow}>
                <Ionicons name={d.icon as any} size={14} color={d.col} />
                <Text style={s.detailLbl}>{d.lbl}</Text>
                <Text style={[s.detailVal, { color: d.col }]}>{d.val}</Text>
              </View>
            ))}
          </View>
        )}

        {/* Partager la session à un coéquipier ou un groupe */}
        {savedSessionId && (
          <TouchableOpacity
            style={[s.shareBtn, { borderColor: rgba(color, 0.5) }]}
            onPress={() => router.push({ pathname: '/share-session', params: { sessionId: savedSessionId } })}
            activeOpacity={0.85}
          >
            <Ionicons name="share-social" size={18} color={color} />
            <Text style={[s.replayTxt, { color }]}>Partager à mes coéquipiers</Text>
          </TouchableOpacity>
        )}

        {/* Boutons */}
        <View style={s.resultBtns}>
          <TouchableOpacity style={[s.replayBtn, { borderColor: color }]} onPress={resetReplay}>
            <Ionicons name="refresh" size={18} color={color} />
            <Text style={[s.replayTxt, { color }]}>Rejouer</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[s.doneBtn, { backgroundColor: color }]} onPress={() => router.back()}>
            <Text style={s.doneTxt}>Terminer</Text>
          </TouchableOpacity>
        </View>

        <View style={{ height: 30 }} />
      </ScrollView>
    </SafeAreaView>
  );
}

// ─── Styles ───────────────────────────────────────────────
const s = StyleSheet.create({
  shareBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, borderWidth: 1, borderRadius: 14, paddingVertical: 14, marginBottom: 12 },
  connectBtn: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 10, paddingVertical: 6, alignSelf: 'center' },
  connectBtnTxt: { fontSize: 12, fontWeight: '800' },
  container: { flex: 1, backgroundColor: COLORS.background },
  center:    { justifyContent: 'center', alignItems: 'center' },

  // Waiting
  topBar:        { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 12 },
  backBtn:       { width: 40, height: 40, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.07)', alignItems: 'center', justifyContent: 'center' },
  modeChip:      { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, borderWidth: 1 },
  modeChipTxt:   { fontSize: 13, fontWeight: '800', letterSpacing: 0.5 },
  waitingBody:   { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 28, paddingVertical: 12 },
  bigIcon:       { width: 100, height: 100, borderRadius: 30, borderWidth: 2, alignItems: 'center', justifyContent: 'center', marginBottom: 20 },
  waitingTitle:  { fontSize: 24, fontWeight: '900', color: '#fff', textAlign: 'center', marginBottom: 8 },
  waitingDesc:   { fontSize: 14, color: 'rgba(255,255,255,0.4)', textAlign: 'center', lineHeight: 21, marginBottom: 20 },
  metaRow:       { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'center', marginBottom: 20 },
  chip:          { flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 12, paddingVertical: 6, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.07)' },
  chipTxt:       { fontSize: 12, fontWeight: '700', color: 'rgba(255,255,255,0.45)' },
  diffRow:       { flexDirection: 'row', gap: 3 },
  diffDot:       { width: 6, height: 6, borderRadius: 3 },
  scoreCard:     { width: '100%', backgroundColor: 'rgba(255,255,255,0.04)', borderRadius: 16, padding: 14, gap: 8, borderWidth: 1, borderColor: 'rgba(255,255,255,0.06)' },
  scoreCardTitle:{ fontSize: 10, fontWeight: '800', color: 'rgba(255,255,255,0.25)', letterSpacing: 2, marginBottom: 4 },
  scoreRow:      { flexDirection: 'row', alignItems: 'center', gap: 8 },
  scoreRowTxt:   { fontSize: 13, color: 'rgba(255,255,255,0.45)' },
  bleCard:       { flexDirection: 'row', alignItems: 'center', gap: 12, marginHorizontal: 20, marginBottom: 12, padding: 14, borderRadius: 16, borderWidth: 1, backgroundColor: 'rgba(255,255,255,0.03)' },
  bleDot:        { width: 10, height: 10, borderRadius: 5 },
  bleTitle:      { fontSize: 13, fontWeight: '800', marginBottom: 2 },
  bleSub:        { fontSize: 11, color: 'rgba(255,255,255,0.3)' },
  launchBtn:     { marginHorizontal: 20, marginBottom: 24, borderRadius: 20, paddingVertical: 18, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 12 },
  launchBtnTxt:  { fontSize: 17, fontWeight: '900', color: '#fff', letterSpacing: 3 },

  // Countdown
  countNum: { fontSize: 150, fontWeight: '900', letterSpacing: -6 },
  countSub: { fontSize: 20, color: 'rgba(255,255,255,0.3)', fontWeight: '800', letterSpacing: 4, marginTop: 8 },

  // Playing
  gameTop:    { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 20, paddingTop: 10, paddingBottom: 12 },
  stopBtn:    { width: 38, height: 38, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.08)', alignItems: 'center', justifyContent: 'center' },
  timerRow:   { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 4 },
  timerTxt:   { fontSize: 24, fontWeight: '900', letterSpacing: 1 },
  timerTrack: { height: 3, backgroundColor: 'rgba(255,255,255,0.06)', borderRadius: 2, overflow: 'hidden' },
  timerFill:  { height: '100%', borderRadius: 2 },
  livesRow:   { flexDirection: 'row', gap: 8 },
  bleMini:    { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  bleMiniDot: { width: 8, height: 8, borderRadius: 4 },
  scoreArea:  { alignItems: 'center', paddingVertical: 10 },
  scoreLbl:   { fontSize: 10, color: 'rgba(255,255,255,0.25)', fontWeight: '800', letterSpacing: 4 },
  scoreBig:   { fontSize: 72, fontWeight: '900', color: '#fff', letterSpacing: -2 },
  comboPill:  { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8, paddingHorizontal: 14, paddingVertical: 6, borderRadius: 20 },
  comboTxt:   { fontSize: 13, fontWeight: '900', letterSpacing: 1 },
  metricsRow: { flexDirection: 'row', paddingHorizontal: 16, gap: 10, marginBottom: 14 },
  metricCard: { flex: 1, backgroundColor: 'rgba(255,255,255,0.04)', borderRadius: 18, padding: 14, alignItems: 'center', gap: 6, borderWidth: 0.5, borderColor: 'rgba(255,255,255,0.06)' },
  metricCardCenter: { borderWidth: 1 },
  metricIcon: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  metricBig:  { fontSize: 22, fontWeight: '900' },
  metricLbl:  { fontSize: 8, color: 'rgba(255,255,255,0.3)', fontWeight: '800', letterSpacing: 1.5 },
  centerZone: { flex: 1, marginHorizontal: 20, borderRadius: 22, borderWidth: 1, borderStyle: 'dashed', alignItems: 'center', justifyContent: 'center', gap: 10 },
  pulseRing:  { position: 'absolute', width: 80, height: 80, borderRadius: 40, borderWidth: 1.5 },
  waitTxt:    { fontSize: 16, fontWeight: '700', letterSpacing: 1 },
  waitSub:    { fontSize: 11, color: 'rgba(255,255,255,0.2)', fontWeight: '600', textAlign: 'center', paddingHorizontal: 20 },
  lastHitForce:{ fontSize: 56, fontWeight: '900' },
  lastHitLbl: { fontSize: 10, color: 'rgba(255,255,255,0.3)', fontWeight: '800', letterSpacing: 3 },
  lastHitReact:{ fontSize: 13, color: 'rgba(255,255,255,0.35)', fontWeight: '600' },
  instrTxt:   { fontSize: 26, fontWeight: '900', textAlign: 'center', paddingHorizontal: 16 },
  instrSub:   { fontSize: 14, color: 'rgba(255,255,255,0.45)', fontWeight: '700', textAlign: 'center' },
  feedbackTxt:{ fontSize: 18, fontWeight: '900', marginTop: 4 },
  levelRow:   { flexDirection: 'row', gap: 8, marginBottom: 18, width: '100%' },
  pickCard:   { marginHorizontal: 20, marginBottom: 12, padding: 12, borderRadius: 16, borderWidth: 1, borderColor: 'rgba(255,255,255,0.08)', backgroundColor: 'rgba(255,255,255,0.03)', gap: 6 },
  pickTitle:  { fontSize: 10, fontWeight: '800', color: 'rgba(255,255,255,0.3)', letterSpacing: 2, marginBottom: 2 },
  pickRow:    { flexDirection: 'row', alignItems: 'center', gap: 8 },
  pickMain:   { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 6 },
  pickName:   { flex: 1, fontSize: 14, fontWeight: '700', color: '#fff' },
  identifyBtn:{ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 6, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.07)' },
  identifyTxt:{ fontSize: 11, fontWeight: '700', color: 'rgba(255,255,255,0.6)' },
  levelBtn:   { flex: 1, alignItems: 'center', paddingVertical: 10, borderRadius: 14, borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)', backgroundColor: 'rgba(255,255,255,0.04)' },
  levelTxt:   { fontSize: 13, fontWeight: '800', color: 'rgba(255,255,255,0.6)' },
  levelSub:   { fontSize: 11, fontWeight: '600', color: 'rgba(255,255,255,0.35)', marginTop: 2 },
  bottomRow:  { paddingHorizontal: 20, paddingVertical: 14 },
  bottomStat: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  bottomStatTxt:{ fontSize: 12, color: 'rgba(255,255,255,0.3)', fontWeight: '600' },

  // Results
  resultScroll: { paddingHorizontal: 20, paddingTop: 20 },
  resultTop:    { alignItems: 'center', marginBottom: 24 },
  gradeCircle:  { width: 80, height: 80, borderRadius: 40, borderWidth: 2.5, alignItems: 'center', justifyContent: 'center', marginBottom: 14 },
  gradeTxt:     { fontSize: 36, fontWeight: '900' },
  resultScore:  { fontSize: 64, fontWeight: '900', letterSpacing: -2 },
  resultScoreLbl:{ fontSize: 10, color: 'rgba(255,255,255,0.25)', fontWeight: '800', letterSpacing: 4 },
  xpRow:        { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10, backgroundColor: 'rgba(255,214,0,0.1)', paddingHorizontal: 16, paddingVertical: 7, borderRadius: 20 },
  xpTxt:        { fontSize: 13, color: '#FFD600', fontWeight: '700' },
  statGrid:     { flexDirection: 'row', flexWrap: 'wrap', gap: 10, justifyContent: 'center', marginBottom: 14 },
  statBox:      { width: '47%', backgroundColor: 'rgba(255,255,255,0.04)', borderRadius: 18, padding: 16, alignItems: 'center', gap: 6, borderWidth: 0.5, borderColor: 'rgba(255,255,255,0.07)' },
  statBig:      { fontSize: 24, fontWeight: '900' },
  statLbl:      { fontSize: 10, color: 'rgba(255,255,255,0.3)', fontWeight: '700', letterSpacing: 0.5, textAlign: 'center' },
  detailCard:   { backgroundColor: 'rgba(255,255,255,0.04)', borderRadius: 18, padding: 16, marginBottom: 16, borderWidth: 0.5, borderColor: 'rgba(255,255,255,0.07)' },
  detailTitle:  { fontSize: 10, fontWeight: '800', color: 'rgba(255,255,255,0.25)', letterSpacing: 2, marginBottom: 12 },
  detailRow:    { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 7, borderBottomWidth: 0.5, borderBottomColor: 'rgba(255,255,255,0.05)' },
  detailLbl:    { flex: 1, fontSize: 13, color: 'rgba(255,255,255,0.4)', fontWeight: '600' },
  detailVal:    { fontSize: 14, fontWeight: '800' },
  resultBtns:   { flexDirection: 'row', gap: 12 },
  replayBtn:    { flex: 1, borderWidth: 1.5, borderRadius: 18, paddingVertical: 16, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  replayTxt:    { fontSize: 15, fontWeight: '700' },
  doneBtn:      { flex: 1, borderRadius: 18, paddingVertical: 16, alignItems: 'center', justifyContent: 'center' },
  doneTxt:      { fontSize: 15, fontWeight: '700', color: '#fff' },

  // Bannière défis complétés
  challengesBanner:     { backgroundColor: 'rgba(255,214,0,0.08)', borderRadius: 18, padding: 16, marginBottom: 14, borderWidth: 1, borderColor: 'rgba(255,214,0,0.25)' },
  challengesBannerHeader:{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 10 },
  challengesBannerTitle: { fontSize: 14, fontWeight: '800', color: '#FFD600' },
  challengeItem:         { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  challengeItemTxt:      { fontSize: 13, color: 'rgba(255,255,255,0.7)', fontWeight: '600' },
});