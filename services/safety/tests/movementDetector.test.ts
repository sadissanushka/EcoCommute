import { MovementDetector } from '../src/detector/movementDetector';

/**
 * Stall & trip-end detection on synthetic GPS traces (proposal Table 6, stages 3-4).
 * Corridor: Kaduwela -> ... -> Colombo Fort ([lng, lat]).
 */
const corridor: [number, number][] = [
  [79.9832, 6.9319],
  [79.9547, 6.9042],
  [79.9234, 6.8996],
  [79.8967, 6.9085],
  [79.8428, 6.9344],
];
const T0 = Date.parse('2026-11-29T07:00:00Z');
const at = (sec: number) => T0 + sec * 1000;
const cfg = { stallMinDurationSec: 300, tripEndDwellSec: 60 };

describe('MovementDetector: stall detection', () => {
  const malabe = { lat: 6.9042, lng: 79.9547 };

  it('raises one stall after 5 min stationary mid-route, then clears when moving', () => {
    const d = new MovementDetector(corridor, cfg);
    const events = [];
    for (let s = 0; s <= 420; s += 30) {
      events.push(...d.process({ lat: malabe.lat + (s % 60 ? 0.00005 : 0), lng: malabe.lng, speedMps: 0.2, recordedAtMs: at(s) }));
    }
    const stalls = events.filter((e) => e.type === 'stall');
    expect(stalls).toHaveLength(1);
    expect((stalls[0] as any).durationSec).toBe(300);

    const moved = d.process({ lat: 6.9000, lng: 79.9300, speedMps: 12, recordedAtMs: at(450) });
    expect(moved).toEqual([{ type: 'stall_cleared', durationSec: 450 }]);
  });

  it('does not raise a stall for slow traffic that keeps moving', () => {
    const d = new MovementDetector(corridor, cfg);
    const events = [];
    for (let i = 0; i <= 20; i++) {
      // ~55 m every 30 s (≈1.8 m/s crawl)
      events.push(...d.process({ lat: 6.9042, lng: 79.9547 - i * 0.0005, speedMps: 1.8, recordedAtMs: at(i * 30) }));
    }
    expect(events.filter((e) => e.type === 'stall')).toHaveLength(0);
  });

  it('does not treat waiting at the trip origin as a stall', () => {
    const d = new MovementDetector(corridor, cfg);
    const events = [];
    for (let s = 0; s <= 900; s += 60) events.push(...d.process({ lat: 6.9319, lng: 79.9832, speedMps: 0, recordedAtMs: at(s) }));
    expect(events).toHaveLength(0);
  });

  it('ignores out-of-order fixes', () => {
    const d = new MovementDetector(corridor, cfg);
    d.process({ ...malabe, recordedAtMs: at(100) });
    expect(d.process({ ...malabe, recordedAtMs: at(50) })).toEqual([]);
  });
});

describe('MovementDetector: trip-end detection', () => {
  const fort = { lat: 6.9344, lng: 79.8428 };

  it('ends the trip after dwelling 60 s at the terminus', () => {
    const d = new MovementDetector(corridor, cfg);
    d.process({ lat: 6.9085, lng: 79.8967, speedMps: 10, recordedAtMs: at(0) }); // Rajagiriya
    expect(d.process({ ...fort, speedMps: 2, recordedAtMs: at(600) })).toEqual([]);
    const ev = d.process({ ...fort, speedMps: 0, recordedAtMs: at(660) });
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: 'trip_end', dwellSec: 60 });
    expect(d.ended).toBe(true);
    expect(d.process({ ...fort, recordedAtMs: at(700) })).toEqual([]);
  });

  it('does not end a trip that has never left the terminus area', () => {
    const d = new MovementDetector(corridor, cfg);
    expect(d.process({ ...fort, recordedAtMs: at(0) })).toEqual([]);
    expect(d.process({ ...fort, recordedAtMs: at(120) })).toEqual([]);
  });

  it('resets the dwell timer if the vehicle drives away before 60 s', () => {
    const d = new MovementDetector(corridor, cfg);
    d.process({ lat: 6.9085, lng: 79.8967, recordedAtMs: at(0) });
    d.process({ ...fort, recordedAtMs: at(600) });
    d.process({ lat: 6.9300, lng: 79.8550, speedMps: 8, recordedAtMs: at(630) }); // ~1.4 km away
    expect(d.process({ ...fort, recordedAtMs: at(680) })).toEqual([]);
  });

  it('does nothing for trip-end without a published corridor', () => {
    const d = new MovementDetector(null, cfg);
    expect(d.process({ ...fort, recordedAtMs: at(0) })).toEqual([]);
    expect(d.process({ ...fort, recordedAtMs: at(600) }).some((e) => e.type === 'trip_end')).toBe(false);
  });
});
