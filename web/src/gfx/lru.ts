interface Node<K, V> {
  key: K;
  value: V;
  prev: Node<K, V> | null;
  next: Node<K, V> | null;
}

/**
 * LRU-Cache: Map key → Knoten + doppelt verkettete Liste (head = ältester, tail = neuester).
 * Treffer verschieben nur Zeiger – keine Allokation und kein Map-Umbau im Hot Path
 * (Map delete+set würde Tombstones erzeugen und periodisch rehashen).
 */
export class LRU<K, V> {
  private map = new Map<K, Node<K, V>>();
  private head: Node<K, V> | null = null;
  private tail: Node<K, V> | null = null;

  constructor(
    public capacity: number,
    private onEvict?: (key: K, value: V) => void,
  ) {}

  get size(): number {
    return this.map.size;
  }

  get(key: K): V | undefined {
    const n = this.map.get(key);
    if (n === undefined) return undefined;
    if (n !== this.tail) this.moveToTail(n);
    return n.value;
  }

  /** Lesen ohne die Reihenfolge zu ändern. */
  peek(key: K): V | undefined {
    return this.map.get(key)?.value;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  set(key: K, value: V): void {
    const ex = this.map.get(key);
    if (ex !== undefined) {
      ex.value = value;
      if (ex !== this.tail) this.moveToTail(ex);
      return;
    }
    const n: Node<K, V> = { key, value, prev: this.tail, next: null };
    if (this.tail) this.tail.next = n;
    else this.head = n;
    this.tail = n;
    this.map.set(key, n);
    if (this.map.size > this.capacity) this.evictOldest();
  }

  delete(key: K): boolean {
    const n = this.map.get(key);
    if (n === undefined) return false;
    this.unlink(n);
    this.map.delete(key);
    return true;
  }

  clear(): void {
    this.map.clear();
    this.head = this.tail = null;
  }

  keys(): IterableIterator<K> {
    return this.map.keys();
  }

  private unlink(n: Node<K, V>): void {
    if (n.prev) n.prev.next = n.next;
    else this.head = n.next;
    if (n.next) n.next.prev = n.prev;
    else this.tail = n.prev;
    n.prev = n.next = null;
  }

  private moveToTail(n: Node<K, V>): void {
    this.unlink(n);
    n.prev = this.tail;
    if (this.tail) this.tail.next = n;
    else this.head = n;
    this.tail = n;
  }

  private evictOldest(): void {
    const n = this.head;
    if (!n) return;
    this.unlink(n);
    this.map.delete(n.key);
    this.onEvict?.(n.key, n.value);
  }
}
