import type { Weapon } from '../shared/protocol';

export function createGameAudio() {
  let context: AudioContext | undefined;
  let noise: AudioBuffer | undefined;

  function unlock() {
    if (!window.AudioContext) return;
    try {
      context ??= new AudioContext();
      if (context.state === 'suspended') void context.resume().catch(() => {});
    } catch {
      // The game also runs on devices with audio disabled.
    }
  }

  function shot(weapon: Weapon, local: boolean) {
    if (!context || context.state !== 'running') return;
    if (!noise) {
      noise = context.createBuffer(1, Math.floor(context.sampleRate * 0.16), context.sampleRate);
      const waveform = noise.getChannelData(0);
      for (let index = 0; index < waveform.length; index++) waveform[index] = Math.random() * 2 - 1;
    }
    const now = context.currentTime;
    const source = context.createBufferSource();
    const filter = context.createBiquadFilter();
    const gain = context.createGain();
    source.buffer = noise;
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(weapon === 'rifle' ? 2100 : 1050, now);
    filter.frequency.exponentialRampToValueAtTime(210, now + 0.11);
    gain.gain.setValueAtTime((weapon === 'rifle' ? 0.16 : 0.08) * (local ? 1 : 0.45), now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    source.connect(filter).connect(gain).connect(context.destination);
    source.start();
    source.stop(now + 0.15);
  }

  function hit() {
    if (!context || context.state !== 'running') return;
    const now = context.currentTime;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'triangle';
    oscillator.frequency.setValueAtTime(820, now);
    oscillator.frequency.exponentialRampToValueAtTime(510, now + 0.07);
    gain.gain.setValueAtTime(0.1, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.085);
    oscillator.connect(gain).connect(context.destination);
    oscillator.start();
    oscillator.stop(now + 0.09);
  }

  return { unlock, shot, hit };
}
