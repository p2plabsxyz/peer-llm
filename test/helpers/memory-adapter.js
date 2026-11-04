// mDNS in memory for @p2plabs/hyperdht-mdns: every adapter on the same bus
// hears every advertisement, as on one multicast network, with nothing on
// the real network. `address` is the sender's address as other devices see
// it. After the adapter in hyperdht-mdns's own test-utils.

export class MemoryAdapter {
  constructor (bus, { address = '127.0.0.1' } = {}) {
    this.bus = bus
    this.address = address
    this.handlers = null
    this.record = null
    this.queries = 0
  }

  browse (query, handlers) {
    this.handlers = handlers
    this.queries++
    this.replay()
    let stopped = false
    return {
      query: () => {
        this.queries++
        this.replay()
      },
      stop: () => {
        if (stopped) return
        stopped = true
        this.handlers = null
      }
    }
  }

  // Everyone answers a query with what they advertise.
  replay () {
    for (const ad of this.bus) {
      if (ad.adapter === this) continue
      setImmediate(() => this.handlers?.onService(service(ad)))
    }
  }

  advertise (record) {
    this.record = record
    const ad = { adapter: this, record }
    for (const other of this.bus) {
      if (other.adapter === this) continue
      setImmediate(() => other.adapter.handlers?.onService(service(ad)))
    }
    this.bus.add(ad)
    let stopped = false
    return {
      stop: () => {
        if (stopped) return
        stopped = true
        this.bus.delete(ad)
        const others = new Set([...this.bus].map((entry) => entry.adapter))
        for (const other of others) {
          if (other === this) continue
          setImmediate(() => other.handlers?.onServiceDown({ name: record.name, referer: { address: this.address, port: record.port } }))
        }
      }
    }
  }
}

function service ({ adapter, record }) {
  return { ...record, referer: { address: adapter.address, port: record.port }, addresses: [adapter.address] }
}
