export class AsyncQueue<T> implements AsyncIterable<T> {
  private buf: (T | undefined)[] = []
  private head = 0
  private count = 0
  private resolvers: (((value: T) => void) | undefined)[] = []
  private resolverHead = 0
  private readonly capacity: number
  /** Count of items dropped because the buffer was full (drop-oldest). */
  dropped = 0

  /**
   * @param options.capacity Max buffered items when nobody is awaiting. When
   * the buffer is full, the OLDEST item is dropped to make room for the new
   * one (`dropped` is incremented). Defaults to Infinity (unbounded).
   *
   * Bounding matters for fan-out streams (e.g. SSE event endpoints) where a
   * slow/stalled consumer would otherwise let the buffer grow without limit
   * and exhaust process memory, since `push` never blocks the producer.
   */
  constructor(options?: { capacity?: number }) {
    const cap = options?.capacity
    if (cap === undefined || cap === Infinity) {
      this.capacity = Infinity
    } else if (Number.isNaN(cap) || cap <= 0) {
      this.capacity = 0
    } else {
      this.capacity = Math.floor(cap)
    }
  }

  private resize(nextCap: number) {
    const current = this.buf.length
    const next = new Array<T | undefined>(nextCap)
    for (let i = 0; i < this.count; i++) {
      let idx = this.head + i
      if (idx >= current) idx -= current
      next[i] = this.buf[idx]
    }
    this.buf = next
    this.head = 0
  }

  private grow() {
    const current = this.buf.length
    const target = current === 0 ? 16 : current * 2
    const nextCap = Number.isFinite(this.capacity) ? Math.min(target, this.capacity) : target
    this.resize(nextCap)
  }

  push(item: T) {
    if (this.resolverHead < this.resolvers.length) {
      const resolve = this.resolvers[this.resolverHead]!
      this.resolvers[this.resolverHead] = undefined
      this.resolverHead++
      if (this.resolverHead === this.resolvers.length) {
        if (this.resolvers.length > 64) {
          this.resolvers = []
        } else {
          this.resolvers.length = 0
        }
        this.resolverHead = 0
      } else if (this.resolverHead >= 64 && this.resolverHead * 2 >= this.resolvers.length) {
        this.resolvers = this.resolvers.slice(this.resolverHead)
        this.resolverHead = 0
      }
      resolve(item)
      return
    }

    if (this.capacity <= 0) {
      this.dropped++
      return
    }

    if (this.count >= this.capacity) {
      const oldest = this.head
      this.buf[oldest] = undefined
      this.head = oldest + 1 === this.buf.length ? 0 : oldest + 1
      this.count--
      this.dropped++
    }

    if (this.count === this.buf.length) {
      this.grow()
    }

    let tail = this.head + this.count
    if (tail >= this.buf.length) tail -= this.buf.length
    this.buf[tail] = item
    this.count++
  }

  /** Number of items currently buffered (not yet consumed). */
  get size() {
    return this.count
  }

  /** Drop all buffered items without retaining references. */
  clear() {
    if (this.count === 0) return
    const len = this.buf.length
    for (let i = 0; i < this.count; i++) {
      let idx = this.head + i
      if (idx >= len) idx -= len
      this.buf[idx] = undefined
    }
    this.head = 0
    this.count = 0
    if (len > 64) this.buf = []
  }

  next(): Promise<T> {
    if (this.count > 0) {
      const item = this.buf[this.head] as T
      this.buf[this.head] = undefined
      this.head = this.head + 1 === this.buf.length ? 0 : this.head + 1
      this.count--
      if (this.count === 0) {
        this.head = 0
        if (this.buf.length > 64) this.buf = []
      } else if (this.buf.length >= 256 && this.count * 4 <= this.buf.length) {
        this.resize(Math.max(16, this.count * 2))
      }
      return Promise.resolve(item)
    }
    return new Promise((resolve) => this.resolvers.push(resolve))
  }

  async *[Symbol.asyncIterator]() {
    while (true) yield await this.next()
  }
}

export async function work<T>(concurrency: number, items: T[], fn: (item: T) => Promise<void>) {
  const pending = [...items]
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (true) {
        const item = pending.pop()
        if (item === undefined) return
        await fn(item)
      }
    }),
  )
}
