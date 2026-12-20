// FNV-1a, 64 bits: the hash llama.cpp's RPC client names a tensor by when it
// asks a stage whether it has that tensor already (SET_TENSOR_HASH), and the
// name the stage's ggml-rpc-server keeps it under in its cache folder.
//
// The 64-bit state is two unsigned 32-bit halves. Multiplying by the prime
// 0x100000001b3 is the low half times 0x1b3 (under 2^41, exact as a double)
// plus the low half shifted 40 bits into the high half.

const TWO_32 = 4294967296

export function fnvStart () {
  return { hi: 0xcbf29ce4, lo: 0x84222325 }
}

// Adds `bytes` to `state` and returns it.
export function fnvUpdate (state, bytes) {
  let hi = state.hi
  let lo = state.lo
  for (let i = 0; i < bytes.length; i++) {
    lo = (lo ^ bytes[i]) >>> 0
    const p = lo * 0x1b3
    const low = p >>> 0
    hi = (Math.imul(hi, 0x1b3) + (lo << 8) + (p - low) / TWO_32) >>> 0
    lo = low
  }
  state.hi = hi
  state.lo = lo
  return state
}

// The 16 lowercase hex digits ggml-rpc-server names the file by.
export function fnvHex (state) {
  return state.hi.toString(16).padStart(8, '0') + state.lo.toString(16).padStart(8, '0')
}
