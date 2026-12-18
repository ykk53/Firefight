export type Box = {
  x: number;
  y: number;
  z: number;
  width: number;
  height: number;
  depth: number;
};

type ObstacleStyle = 'boundary' | 'workshop' | 'cargo' | 'barrier' | 'crate';
export type ArenaObstacle = Box & { style: ObstacleStyle; color?: number };

export const ARENA_HALF_WIDTH = 20;
export const ARENA_HALF_DEPTH = 27;

export const spawns = [
  { x: 0, z: 23, yaw: 0 },
  { x: 0, z: -23, yaw: Math.PI },
] as const;

export const obstacles: ArenaObstacle[] = [
  { x: -20, y: 2.1, z: 0, width: 0.7, height: 4.2, depth: 54, style: 'boundary' },
  { x: 20, y: 2.1, z: 0, width: 0.7, height: 4.2, depth: 54, style: 'boundary' },
  { x: 0, y: 2.1, z: -27, width: 40.7, height: 4.2, depth: 0.7, style: 'boundary' },
  { x: 0, y: 2.1, z: 27, width: 40.7, height: 4.2, depth: 0.7, style: 'boundary' },
  { x: 0, y: 2.05, z: 0, width: 7, height: 4.1, depth: 8.5, style: 'workshop' },
  { x: -9.9, y: 1.45, z: -11.8, width: 3.1, height: 2.9, depth: 9.2, style: 'cargo', color: 0x75453a },
  { x: 9.9, y: 1.45, z: 11.8, width: 3.1, height: 2.9, depth: 9.2, style: 'cargo', color: 0x466663 },
  { x: 2.6, y: 1.3, z: -17, width: 6.5, height: 2.6, depth: 2.8, style: 'cargo', color: 0x535e64 },
  { x: -2.6, y: 1.3, z: 17, width: 6.5, height: 2.6, depth: 2.8, style: 'cargo', color: 0x71624b },
  { x: 8, y: 0.71, z: -5.3, width: 4.9, height: 1.42, depth: 0.95, style: 'barrier' },
  { x: -8, y: 0.71, z: 5.3, width: 4.9, height: 1.42, depth: 0.95, style: 'barrier' },
  { x: -15, y: 1.05, z: -1.6, width: 2.55, height: 2.1, depth: 2.4, style: 'crate' },
  { x: 15, y: 1.05, z: 1.6, width: 2.55, height: 2.1, depth: 2.4, style: 'crate' },
];
