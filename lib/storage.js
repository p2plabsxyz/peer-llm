// Where a Mesh keeps its keys, meshes and peer scores. Any object with these
// two methods works; lib/node/storage.js keeps JSON files on disk, and PeerSky
// passes one that seals mesh secrets with the OS keychain.
//
//   get(name) -> Promise<object | null>
//   put(name, value) -> Promise<void>

export class MemoryStorage {
  constructor () {
    this.data = new Map()
  }

  async get (name) {
    const v = this.data.get(name)
    return v === undefined ? null : JSON.parse(v)
  }

  async put (name, value) {
    this.data.set(name, JSON.stringify(value))
  }
}
