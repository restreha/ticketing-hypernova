/**
 * Cache en memoria con TTL corto y "single-flight": si 1.000 requests piden la misma
 * clave mientras no hay valor, solo UNA consulta llega a PostgreSQL y las demás esperan
 * esa misma promesa. Con TTL de 1 s, la cartelera aguanta tráfico arbitrario con a lo
 * sumo ~1 consulta/s por clave, y la disponibilidad mostrada nunca tiene más de 1 s de
 * antigüedad. La compra NO usa este cache: siempre decide contra la base.
 */
export class MicroCache<T> {
  private readonly values = new Map<string, { at: number; value: T }>();
  private readonly inflight = new Map<string, Promise<T>>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 1000,
  ) {}

  async get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.values.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.value;
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const p = load()
      .then((value) => {
        if (this.values.size >= this.maxEntries) this.values.clear();
        this.values.set(key, { at: Date.now(), value });
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  invalidate(key?: string) {
    if (key) this.values.delete(key);
    else this.values.clear();
  }
}
