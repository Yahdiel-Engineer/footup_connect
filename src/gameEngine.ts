// src/gameEngine.ts
// Moteur des modes de jeu : allume les cibles (commandes BLE sur ff02), décide quelles frappes
// comptent, et prévient l'écran de partie (points, ratés, bonus, vies, consignes).
import { Impact, lightTarget } from './bleService';

// ─── Niveaux ───────────────────────────────────────────────
export type Level = 'facile' | 'normal' | 'difficile';
export const LEVELS: { id: Level; label: string }[] = [
  { id: 'facile',    label: 'Facile' },
  { id: 'normal',    label: 'Normal' },
  { id: 'difficile', label: 'Difficile' },
];

type PerLevel = Record<Level, number>;
const L = (facile: number, normal: number, difficile: number): PerLevel => ({ facile, normal, difficile });

// ─── Réglages par mode ─────────────────────────────────────
// duration : durée de la partie en secondes (0 = sans limite, ex. Survie)
// timeoutMs : temps laissé pour frapper une cible allumée
interface ModeConfig {
  duration: PerLevel;
  timeoutMs?: PerLevel;
  startLength?: PerLevel;  // séquence / mémoire : longueur de départ
  showMs?: PerLevel;       // mémoire : durée d'affichage de chaque étape
  fakeRate?: PerLevel;     // fausses cibles : proportion de cibles rouges
  toleranceG?: PerLevel;   // défi force : écart accepté (g)
  maxForceG?: PerLevel;    // défi force : force demandée maximale (g)
}

export const MODE_CONFIG: Record<string, ModeConfig> = {
  'flash':           { duration: L(45, 60, 90),    timeoutMs: L(3000, 2000, 1300) },
  'multi-rush':      { duration: L(60, 90, 120),   timeoutMs: L(4000, 3000, 2200) },   // par cible de la vague
  'force-challenge': { duration: L(60, 90, 120),   timeoutMs: L(6000, 5000, 4000), toleranceG: L(8, 5, 3), maxForceG: L(30, 45, 60) },
  'max-power':       { duration: L(30, 45, 60) },
  'sequence':        { duration: L(90, 120, 180),  timeoutMs: L(4000, 3000, 2000), startLength: L(2, 3, 4) },
  'memory-seq':      { duration: L(120, 180, 240), startLength: L(2, 3, 4), showMs: L(900, 700, 500) },
  'fake-targets':    { duration: L(60, 90, 120),   timeoutMs: L(2500, 2000, 1500), fakeRate: L(0.25, 0.35, 0.45) },
  'sprint-60':       { duration: L(60, 60, 60) },
  'endurance':       { duration: L(180, 300, 420), timeoutMs: L(3000, 2500, 2000) },
  'survival':        { duration: L(0, 0, 0),       timeoutMs: L(3000, 2200, 1500) },
  'combo-king':      { duration: L(60, 90, 120),   timeoutMs: L(3000, 2200, 1500) },
};

export function modeDuration(slug: string, level: Level): number {
  return MODE_CONFIG[slug]?.duration[level] ?? 60;
}

// ─── Couleurs envoyées aux cibles ──────────────────────────
const GREEN = '#00E676';
const RED   = '#FF1744';
const BLUE  = '#448AFF';
const PINK  = '#E040FB';
const MEMORY_COLORS = ['#448AFF', '#FFD600', '#E040FB', '#00BCD4', '#FF6D00', '#FFFFFF'];

// ─── Ce que le moteur signale à l'écran ────────────────────
export interface EngineCallbacks {
  /** Bonne frappe. points absent = score calculé par l'écran (force, réaction, combo). */
  onHit(forceG: number, reactionMs: number, points?: number): void;
  /** Frappe ratée ou cible manquée : remet le combo à zéro (penalty = points retirés). */
  onMiss(label: string, penalty?: number): void;
  /** Points en plus sans frappe (vague ou séquence réussie, cible rouge évitée). */
  onBonus(points: number, label: string): void;
  /** Mode Survie : une cible a expiré. */
  onLifeLost(): void;
  /** Consigne affichée en grand pendant la partie. */
  onInstruction(text: string, sub?: string): void;
}

type Kind = 'reaction' | 'rush' | 'free' | 'force' | 'sequence' | 'memory' | 'fake';
const KIND: Record<string, Kind> = {
  'flash': 'reaction', 'combo-king': 'reaction', 'endurance': 'reaction', 'survival': 'reaction',
  'multi-rush': 'rush', 'sprint-60': 'free', 'max-power': 'free', 'force-challenge': 'force',
  'sequence': 'sequence', 'memory-seq': 'memory', 'fake-targets': 'fake',
};

const rand = (min: number, max: number) => min + Math.random() * (max - min);

export class GameEngine {
  private readonly kind: Kind;
  private readonly cfg: ModeConfig;
  private running = false;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private lit = new Map<string, { since: number; fake?: boolean }>();
  private stimulus = 0;          // change à chaque nouvelle cible : invalide les délais en attente
  private startedAt = 0;
  private lastHitAt = 0;
  // séquence / mémoire
  private seq: string[] = [];
  private seqIdx = 0;
  private accepting = false;
  private stepAt = 0;
  // défi force
  private requestedG = 0;

  constructor(
    private readonly slug: string,
    private readonly level: Level,
    private readonly targets: string[],
    private readonly cb: EngineCallbacks,
  ) {
    this.kind = KIND[slug] ?? 'reaction';
    this.cfg = MODE_CONFIG[slug] ?? MODE_CONFIG['flash'];
  }

  start(): void {
    if (this.running || this.targets.length === 0) return;
    this.running = true;
    this.startedAt = this.lastHitAt = Date.now();
    switch (this.kind) {
      case 'reaction': this.nextReaction(); break;
      case 'rush':     this.nextWave(); break;
      case 'free':     this.startFree(); break;
      case 'force':    this.nextForce(); break;
      case 'sequence': this.newSequence(this.cfg.startLength?.[this.level] ?? 3); break;
      case 'memory':   this.newMemory(this.cfg.startLength?.[this.level] ?? 3); break;
      case 'fake':     this.nextFake(); break;
    }
  }

  stop(): void {
    this.running = false;
    this.timers.forEach(clearTimeout);
    this.timers.clear();
    this.lit.clear();
    this.targets.forEach(id => lightTarget(id, null));
  }

  handleImpact(imp: Impact): void {
    if (!this.running || !this.targets.includes(imp.targetId)) return;
    const now = Date.now();
    const id = imp.targetId;
    const force = imp.acceleration;
    const lit = this.lit.get(id);

    switch (this.kind) {
      case 'reaction': {
        if (!lit) { this.cb.onMiss('Mauvaise cible'); return; }
        this.stimulus++;
        this.off(id);
        this.cb.onHit(force, now - lit.since);
        this.nextReaction(id);
        return;
      }
      case 'rush': {
        if (!lit) { this.cb.onMiss('Déjà touchée'); return; }
        this.off(id);
        this.cb.onHit(force, now - lit.since);
        if (this.lit.size === 0) {
          this.stimulus++;
          this.cb.onBonus(100 * this.targets.length, 'Vague complète !');
          this.nextWave();
        }
        return;
      }
      case 'free': {
        const points = this.slug === 'max-power' ? Math.round(force * 10) : undefined;
        this.cb.onHit(force, now - this.lastHitAt, points);
        this.lastHitAt = now;
        return;
      }
      case 'force': {
        if (!lit) { this.cb.onMiss('Mauvaise cible'); return; }
        this.stimulus++;
        this.off(id);
        const tol = this.cfg.toleranceG?.[this.level] ?? 5;
        const diff = Math.abs(force - this.requestedG);
        if (diff <= tol) this.cb.onHit(force, now - lit.since, Math.round(300 * (1 - 0.5 * diff / tol)));
        else this.cb.onMiss(`${force.toFixed(0)} g au lieu de ${this.requestedG} g`);
        this.nextForce(id);
        return;
      }
      case 'sequence': {
        if (!this.accepting) return;
        if (id !== this.seq[this.seqIdx]) { this.failSequence('Mauvais ordre'); return; }
        this.stimulus++;
        this.accepting = false;               // plus rien ne compte avant que l'étape suivante s'allume
        this.off(id);
        this.cb.onHit(force, now - this.stepAt);
        this.seqIdx++;
        if (this.seqIdx >= this.seq.length) {
          this.cb.onBonus(100 * this.seq.length, `Séquence de ${this.seq.length} réussie !`);
          const len = Math.min(this.seq.length + 1, 10);
          this.later(800, () => this.newSequence(len));
        } else {
          this.later(250, () => this.showStep());
        }
        return;
      }
      case 'memory': {
        if (!this.accepting) return;          // pendant l'affichage, les frappes sont ignorées
        if (id !== this.seq[this.seqIdx]) { this.failMemory(); return; }
        this.cb.onHit(force, now - this.stepAt, 50);
        this.stepAt = now;
        this.seqIdx++;
        if (this.seqIdx >= this.seq.length) {
          this.accepting = false;
          this.stimulus++;
          this.cb.onBonus(150 * this.seq.length, `Mémoire de ${this.seq.length} réussie !`);
          const len = Math.min(this.seq.length + 1, 12);
          this.later(1200, () => this.newMemory(len));
        } else {
          this.cb.onInstruction('À toi !', `${this.seqIdx}/${this.seq.length} frappes`);
        }
        return;
      }
      case 'fake': {
        if (!lit) { this.cb.onMiss('Aucune cible allumée'); return; }
        this.stimulus++;
        this.off(id);
        if (lit.fake) this.cb.onMiss('Cible rouge !', 100);
        else this.cb.onHit(force, now - lit.since);
        this.nextFake(id);
        return;
      }
    }
  }

  // ─── Outils ──────────────────────────────────────────────
  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => { this.timers.delete(t); if (this.running) fn(); }, ms);
    this.timers.add(t);
  }
  private light(id: string, color: string, mode: 'static' | 'blink' | 'pulse' = 'static', fake?: boolean): void {
    this.lit.set(id, { since: Date.now(), fake });
    lightTarget(id, color, mode);
  }
  private off(id: string): void {
    this.lit.delete(id);
    lightTarget(id, null);
  }
  private allOff(): void {
    this.targets.forEach(id => this.off(id));
  }
  /** Cible au hasard, si possible différente de la précédente. */
  private pick(exclude?: string): string {
    const pool = this.targets.length > 1 && exclude ? this.targets.filter(t => t !== exclude) : this.targets;
    return pool[Math.floor(Math.random() * pool.length)];
  }
  private randomSequence(len: number): string[] {
    const s: string[] = [];
    for (let i = 0; i < len; i++) {
      // pas plus de 2 fois la même cible d'affilée
      const twice = i >= 2 && s[i - 1] === s[i - 2];
      s.push(twice ? this.pick(s[i - 1]) : this.targets[Math.floor(Math.random() * this.targets.length)]);
    }
    return s;
  }
  private flashAll(color: string, ms: number): void {
    this.targets.forEach(id => lightTarget(id, color));
    this.later(ms, () => this.targets.forEach(id => lightTarget(id, null)));
  }
  private timeout(): number {
    const base = this.cfg.timeoutMs?.[this.level] ?? 2500;
    if (this.slug !== 'endurance') return base;
    // Endurance : le temps pour frapper diminue jusqu'à la moitié en fin de partie
    const total = this.cfg.duration[this.level] * 1000;
    const progress = Math.min(1, (Date.now() - this.startedAt) / total);
    return Math.max(700, base * (1 - 0.5 * progress));
  }

  // ─── Réaction : Flash, Combo King, Endurance, Survie ─────
  private nextReaction(prev?: string): void {
    this.later(rand(300, 1000), () => {
      const id = this.pick(prev);
      const token = ++this.stimulus;
      this.light(id, GREEN);
      this.cb.onInstruction('Frappe la cible allumée !');
      this.later(this.timeout(), () => {
        if (token !== this.stimulus || !this.lit.has(id)) return;
        this.stimulus++;
        this.off(id);
        this.cb.onMiss('Trop lent !');
        if (this.slug === 'survival') this.cb.onLifeLost();
        this.nextReaction(id);
      });
    });
  }

  // ─── Multi-Target Rush : toutes les cibles à la fois ─────
  private nextWave(): void {
    this.later(500, () => {
      const token = ++this.stimulus;
      this.targets.forEach(id => this.light(id, GREEN));
      this.cb.onInstruction('Frappe toutes les cibles !', `${this.targets.length} cibles allumées`);
      this.later((this.cfg.timeoutMs?.[this.level] ?? 3000) * this.targets.length, () => {
        if (token !== this.stimulus || this.lit.size === 0) return;
        this.stimulus++;
        this.allOff();
        this.cb.onMiss('Vague ratée');
        this.nextWave();
      });
    });
  }

  // ─── Sprint / Max Power : toutes allumées, chaque frappe compte ─
  private startFree(): void {
    this.targets.forEach(id => this.light(id, this.slug === 'max-power' ? RED : GREEN));
    this.cb.onInstruction(
      this.slug === 'max-power' ? 'Frappe le plus fort possible !' : 'Un maximum de frappes !',
      'Toutes les cibles comptent',
    );
  }

  // ─── Défi Force ──────────────────────────────────────────
  private nextForce(prev?: string): void {
    this.later(rand(500, 1000), () => {
      const max = this.cfg.maxForceG?.[this.level] ?? 45;
      this.requestedG = Math.round(rand(15, max) / 5) * 5;          // 15, 20, 25… (au-dessus du seuil de 12 g)
      const tol = this.cfg.toleranceG?.[this.level] ?? 5;
      const id = this.pick(prev);
      const token = ++this.stimulus;
      this.light(id, PINK);
      this.cb.onInstruction(`Frappe à ${this.requestedG} g`, `± ${tol} g sur la cible allumée`);
      this.later(this.cfg.timeoutMs?.[this.level] ?? 5000, () => {
        if (token !== this.stimulus || !this.lit.has(id)) return;
        this.stimulus++;
        this.off(id);
        this.cb.onMiss('Trop lent !');
        this.nextForce(id);
      });
    });
  }

  // ─── Séquence : les cibles s'allument une par une, dans l'ordre ─
  private newSequence(len: number): void {
    this.seq = this.randomSequence(len);
    this.seqIdx = 0;
    this.later(600, () => this.showStep());
  }
  private showStep(): void {
    const id = this.seq[this.seqIdx];
    const token = ++this.stimulus;
    this.accepting = true;
    this.stepAt = Date.now();
    this.light(id, BLUE);
    this.cb.onInstruction('Suis la séquence', `Étape ${this.seqIdx + 1}/${this.seq.length}`);
    this.later(this.cfg.timeoutMs?.[this.level] ?? 3000, () => {
      if (token !== this.stimulus) return;
      this.failSequence('Trop lent !');
    });
  }
  private failSequence(label: string): void {
    this.accepting = false;
    this.stimulus++;
    this.allOff();
    this.cb.onMiss(label);
    this.flashAll(RED, 400);
    this.later(1000, () => { this.seqIdx = 0; this.showStep(); });   // on rejoue la même séquence
  }

  // ─── Séquence Mémoire : on montre, puis on reproduit sans lumière ─
  private newMemory(len: number): void {
    this.seq = this.randomSequence(len);
    this.playback();
  }
  private playback(): void {
    this.accepting = false;
    this.seqIdx = 0;
    this.allOff();
    this.cb.onInstruction('Mémorise la séquence…', `${this.seq.length} cibles`);
    const showMs = this.cfg.showMs?.[this.level] ?? 700;
    let t = 800;
    this.seq.forEach(id => {
      const color = MEMORY_COLORS[this.targets.indexOf(id) % MEMORY_COLORS.length];
      this.later(t, () => this.light(id, color));
      this.later(t + showMs, () => this.off(id));
      t += showMs + 300;
    });
    this.later(t, () => {
      this.accepting = true;
      this.stepAt = Date.now();
      const token = ++this.stimulus;
      this.cb.onInstruction('À toi !', `Reproduis les ${this.seq.length} frappes`);
      // 4 s par frappe pour reproduire la séquence
      this.later(this.seq.length * 4000, () => {
        if (token !== this.stimulus || !this.accepting) return;
        this.failMemory('Temps écoulé');
      });
    });
  }
  private failMemory(label = 'Erreur de séquence'): void {
    this.accepting = false;
    this.stimulus++;
    this.cb.onMiss(label);
    this.flashAll(RED, 500);
    this.later(1300, () => this.playback());                          // on remontre la même séquence
  }

  // ─── Fausses cibles : vert = frappe, rouge = ne frappe pas ─
  private nextFake(prev?: string): void {
    this.later(rand(400, 1100), () => {
      const id = this.pick(prev);
      const fake = Math.random() < (this.cfg.fakeRate?.[this.level] ?? 0.3);
      const token = ++this.stimulus;
      this.light(id, fake ? RED : GREEN, 'static', fake);
      this.cb.onInstruction(fake ? 'Rouge : ne frappe pas !' : 'Vert : frappe !');
      this.later(this.cfg.timeoutMs?.[this.level] ?? 2000, () => {
        if (token !== this.stimulus || !this.lit.has(id)) return;
        this.stimulus++;
        this.off(id);
        if (fake) this.cb.onBonus(50, 'Bien évitée !');
        else this.cb.onMiss('Trop lent !');
        this.nextFake(id);
      });
    });
  }
}
