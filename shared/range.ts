import type { Box } from './arena';
import { zoneDamage } from './combat';
import type { HitZone } from './protocol';
import { BULLET_RANGE, BULLET_SPEED, RIFLE_MAGAZINE, RIFLE_RELOAD_MS, RIFLE_SHOT_INTERVAL_MS } from './simulation';

export type RangeTuning = {
  shotIntervalMs: number;
  reloadMs: number;
  magazine: number;
  bulletSpeed: number;
  bulletRange: number;
  damageHead: number;
  damageChest: number;
  damageAbdomen: number;
  damageLimbs: number;
  recoil: number;
};

export type RangeStats = {
  shots: number;
  hits: number;
  downs: number;
  lastTarget: string | null;
  lastZone: HitZone | null;
  lastDamage: number | null;
};

export const defaultRangeTuning: RangeTuning = {
  shotIntervalMs: RIFLE_SHOT_INTERVAL_MS,
  reloadMs: RIFLE_RELOAD_MS,
  magazine: RIFLE_MAGAZINE,
  bulletSpeed: BULLET_SPEED,
  bulletRange: BULLET_RANGE,
  damageHead: zoneDamage.head,
  damageChest: zoneDamage.chest,
  damageAbdomen: zoneDamage.abdomen,
  damageLimbs: zoneDamage.limbs,
  recoil: 1,
};

type TuningField = { key: keyof RangeTuning; label: string; min: number; max: number; step: number };
export const rangeTuningFields: readonly TuningField[] = [
  { key: 'shotIntervalMs', label: '开火间隔（毫秒）', min: 60, max: 1000, step: 10 },
  { key: 'reloadMs', label: '换弹时间（毫秒）', min: 100, max: 5000, step: 50 },
  { key: 'magazine', label: '弹匣容量', min: 1, max: 80, step: 1 },
  { key: 'bulletSpeed', label: '弹体速度（游戏单位/秒）', min: 10, max: 250, step: 1 },
  { key: 'bulletRange', label: '弹体射程（游戏单位）', min: 3, max: 100, step: 1 },
  { key: 'damageHead', label: '头部伤害', min: 1, max: 200, step: 1 },
  { key: 'damageChest', label: '胸部伤害', min: 1, max: 200, step: 1 },
  { key: 'damageAbdomen', label: '腹部伤害', min: 1, max: 200, step: 1 },
  { key: 'damageLimbs', label: '四肢伤害', min: 1, max: 200, step: 1 },
  { key: 'recoil', label: '武器后坐表现（倍率）', min: 0, max: 3, step: 0.1 },
];

export function sanitizeRangeTuning(value?: Partial<RangeTuning> | null): RangeTuning {
  const tuning = { ...defaultRangeTuning };
  for (const { key, min, max, step } of rangeTuningFields) {
    const raw = value?.[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const amount = Math.min(max, Math.max(min, raw));
      tuning[key] = step < 1 ? Math.round(amount * 10) / 10 : Math.round(amount);
    }
  }
  return tuning;
}

export const rangeSpawn = { x: 0, z: 5.2, yaw: 0 } as const;
export const rangeWalls: readonly Box[] = [
  { x: -8.25, y: 1.8, z: -6.5, width: 0.5, height: 3.6, depth: 29 },
  { x: 8.25, y: 1.8, z: -6.5, width: 0.5, height: 3.6, depth: 29 },
  { x: 0, y: 1.8, z: -20.75, width: 17, height: 3.6, depth: 0.5 },
  { x: 0, y: 1.8, z: 7.75, width: 17, height: 3.6, depth: 0.5 },
  { x: 6.15, y: 0.6, z: -6.3, width: 1.2, height: 1.2, depth: 1.05 },
];

export const rangeDummies = [
  { id: 'dummy-1', label: '假人 01', x: -4.25, z: -2.5 },
  { id: 'dummy-2', label: '假人 02', x: 3.7, z: -8.9 },
  { id: 'dummy-3', label: '假人 03', x: -4.8, z: -15.4 },
] as const;

export const rangeBoards = [
  { id: 'board-1', label: '标靶 01', x: 0, y: 1.58, z: -4, radius: 0.48 },
  { id: 'board-2', label: '标靶 02', x: -3.15, y: 1.52, z: -10.8, radius: 0.52 },
  { id: 'board-3', label: '标靶 03', x: 6.7, y: 1.85, z: -14.7, radius: 0.62 },
  { id: 'board-4', label: '标靶 04', x: -1.9, y: 1.72, z: -18.1, radius: 0.54 },
] as const;
