import { MicroCache } from '../../src/events/micro-cache';

describe('MicroCache (disponibilidad bajo tráfico)', () => {
  it('single-flight: 1.000 lecturas concurrentes => 1 sola carga', async () => {
    const cache = new MicroCache<number>(1000);
    let loads = 0;
    const load = async () => {
      loads++;
      await new Promise((r) => setTimeout(r, 20));
      return 42;
    };
    const values = await Promise.all(Array.from({ length: 1000 }, () => cache.get('k', load)));
    expect(values.every((v) => v === 42)).toBe(true);
    expect(loads).toBe(1);
  });

  it('respeta el TTL: tras vencer vuelve a cargar', async () => {
    const cache = new MicroCache<number>(30);
    let n = 0;
    const load = async () => ++n;
    expect(await cache.get('k', load)).toBe(1);
    expect(await cache.get('k', load)).toBe(1);
    await new Promise((r) => setTimeout(r, 40));
    expect(await cache.get('k', load)).toBe(2);
  });

  it('un error no queda cacheado', async () => {
    const cache = new MicroCache<number>(1000);
    await expect(cache.get('k', async () => Promise.reject(new Error('db caída')))).rejects.toThrow('db caída');
    expect(await cache.get('k', async () => 7)).toBe(7);
  });
});
