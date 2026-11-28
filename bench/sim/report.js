// A short markdown page for each sim result: what was run and its numbers.
// No host names, user names or paths: results carry device names the sim
// gave its emulated devices, and nothing of this machine.

const pct = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : 'n/a')
const num = (v, d = 1) => (Number.isFinite(v) ? Number(v).toFixed(d) : 'n/a')

function table (head, rows) {
  return [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n')
}

function devicesList (route) {
  if (!route?.devices?.length) return 'n/a'
  if (route.mode !== 'pipeline' || route.devices.length < 2) return route.executor || route.devices[0].name
  return route.devices.map((d) => `${d.name} ${d.layers}`).join(' + ')
}

function setupLine (setup) {
  if (!setup) return ''
  const h = setup.health || {}
  return `${setup.devices} devices in ${setup.workers} processes, linked in ${Math.round(setup.linkMs / 1000)} s${setup.seen && setup.seen.min < setup.devices - 1 ? ` (each sees ${setup.seen.min} to ${setup.seen.max} others, median ${setup.seen.median}: a device keeps 64 peers at most)` : ''}; event loop p99 ${num(h.lagP99Ms)} ms, frames ${num(h.frameLateMs, 2)} ms late on average; machine load ${num(setup.machine?.before?.load)} before, ${num(setup.machine?.after?.load)} after.`
}

const PAGES = {
  devices (r) {
    const c = r.calibration
    const out = [
      '# Emulated devices',
      '',
      r.note,
      '',
      `A token takes t0 + bytes read / (efficiency x bandwidth). t0 = ${num(c.t0Ms, 2)} ms, from the M5 measured on two models (${c.model}, ${(c.tokenBytes / 1e6).toFixed(0)} MB a token, on the home network; Qwen3.5 4B, ${(c.real4B.tokenBytes / 1e9).toFixed(2)} GB a token, ${c.real4B.file}). Efficiency, the share of a device's memory bandwidth a token's weights stream at: ${Object.entries(c.devices).map(([id, d]) => `${id} ${num(d.eff, 3)}`).join(', ')}; a device not measured gets its class's mean, GPU ${num(c.classes.gpu.eff, 3)}, CPU ${num(c.classes.cpu.eff, 3)}.`,
      '',
      table(['Measured device', 'Model', 'Measured tokens/s', 'Class model', 'Error', 'Left out of its class', 'Error'], c.fit.map((f) => [f.label, `${(f.tokenBytes / 1e9).toFixed(2)} GB a token (${f.source})`, num(f.measured), num(f.model), pct(f.error), f.leaveOneOut === null ? 'n/a (only one)' : num(f.leaveOneOut), f.leaveOneOutError === null ? 'n/a' : pct(f.leaveOneOutError)])),
      '',
      `Split: a Wi-Fi hop costs ${num(c.split.hopMs)} ms a token (fitted on the M1 split), a CPU runs its part of a split ${num(c.split.cpuStageFactor, 2)} times slower than alone, and its part of a prompt ${num(c.split.cpuStagePromptFactor, 1)} times slower (both fitted on the Pi split, the second on its first token alone). Per hop llama.cpp's RPC adds ${c.hop.fixed} ms and ${c.hop.roundTrips} round trips a token (fitted on real llama.cpp on one machine); a split's tunnel frames wait ${c.hop.tunnelExtraMs} ms more each way than pings (fitted to the Wi-Fi hop).`,
      '',
      '## Device types',
      '',
      table(['Device', 'Memory GiB', 'Lends GiB', 'Bandwidth GB/s', 'Speed GB/s', 'How', 'Stage factor', '0.8B tokens/s', '70B 2-bit alone', '70B 4-bit alone', 'Splits'], r.table.map((t) => [t.label, num(t.memoryGiB), num(t.lendGiB, 2), num(t.bandwidth, 1), num(t.decodeGBps, 1), t.decodeHow, `${num(t.stageFactor, 2)}`, num(t.tokensPerSecondAlone['qwen-0.8b']), t.tokensPerSecondAlone['deepseek-70b-q2'] === null ? 'does not fit' : num(t.tokensPerSecondAlone['deepseek-70b-q2'], 2), t.tokensPerSecondAlone['llama-70b-q4'] === null ? 'does not fit' : num(t.tokensPerSecondAlone['llama-70b-q4'], 2), t.splits ? 'yes' : 'no (phone)'])),
      '',
      'Sources of the bandwidths:',
      '',
      ...[...new Set(r.table.map((t) => t.source))].map((s) => `- ${s}`),
      '',
      '## The home results, emulated',
      '',
      table(['Setup', 'Measured tokens/s', 'Emulated tokens/s', 'Error', 'Measured first token (ms)', 'Emulated first token (ms)'], r.home.map((h) => [h.label, h.measured?.tokensPerSecond ? num(h.measured.tokensPerSecond) : (h.measured?.error || 'n/a'), h.emulated.error && !h.emulated.tokensPerSecond ? h.emulated.error : num(h.emulated.tokensPerSecond), pct(h.error), h.measured?.firstTokenMs ?? 'n/a', h.emulated.firstTokenMs ?? 'n/a'])),
      '',
      setupLine(r.setup),
      '',
      '## Real llama.cpp splits on one machine, emulated',
      '',
      `Not used in any fit: ${r.real.files.join(', ')}. Three devices of the M5's kind on loopback, every frame between them delayed by half the round trip.`,
      '',
      table(['Round trip (ms)', 'Over 2, real', 'Emulated', 'Error', 'Over 3, real', 'Emulated', 'Error', '4B over 3, real', 'Emulated', 'Error'], r.real.rows.map((row) => [row.rtt, ...['two', 'three', 'fourB'].flatMap((k) => row[k] ? [num(row[k].measured, 2), num(row[k].tokensPerSecond, 2), pct(row[k].error)] : ['', '', ''])])),
      '',
      'First token (ms), the same runs:',
      '',
      table(['Round trip (ms)', 'Over 2, real', 'Emulated', 'Error', 'Over 3, real', 'Emulated', 'Error', '4B over 3, real', 'Emulated', 'Error'], r.real.rows.map((row) => [row.rtt, ...['two', 'three', 'fourB'].flatMap((k) => row[k] ? [num(row[k].measuredFirstMs, 0), num(row[k].firstTokenMs, 0), pct(row[k].firstError)] : ['', '', ''])]))
    ]
    return out.join('\n') + '\n'
  },

  home (r) {
    const out = ['# The home mesh, emulated', '', r.note, '']
    out.push(table(['The MacBook lends', 'Asked from', 'Lending (GiB)', 'Plan', 'Devices (blocks)', 'Estimate tokens/s', 'Ran tokens/s', 'First token (ms)', 'Modeled tokens/s'], r.rows.map((row) => [`${row.lend} GiB`, row.asker, Object.entries(row.lending).map(([n, g]) => `${n} ${num(g, 2)}`).join(', '), row.plan.ok ? row.plan.mode : `no: ${row.plan.reason}`, devicesList(row.route), num(row.plan.estimate, 2), num(row.tokensPerSecond, 2), row.firstTokenMs ?? '', num(row.modeled, 2)])))
    out.push('')
    out.push('')
    out.push(setupLine(r.rows[0]?.setup))
    return out.join('\n') + '\n'
  },

  giant (r) {
    const out = ['# A trillion parameters and more', '', r.note, '']
    out.push(table(['Model', 'Repo, quant', 'File GB', 'Needs GiB', 'Parameters', 'A token reads GB', 'Experts'], Object.entries(r.models).map(([k, m]) => [k, `${m.repo} ${m.quant}`, num(m.fileGB, 1), num(m.needGiB, 1), `${(m.parameters / 1e9).toFixed(0)}B`, num(m.activeGB, 1), m.experts ? `${m.experts.used} of ${m.experts.count}` : 'dense'])))
    out.push('')
    for (const row of r.rows) {
      out.push(`## ${row.id}: ${row.devices} devices${row.defaults ? ', the SDK\'s default timeouts' : ''}`)
      out.push('')
      out.push(`${Object.entries(row.types).map(([t, n]) => `${n} ${t}`).join(', ')}. The iPhone sees ${row.seen} others; together they lend ${row.lendGiB} GiB.`)
      out.push('')
      out.push(table(['Model', 'Plan', 'Devices', 'Head: fast / RAM / disk GiB', 'Estimate tokens/s', 'Ran tokens/s', 'First token (ms)', 'First answer (s, tries)', 'Ran on'], Object.entries(row.runs).map(([k, x]) => [k, x.plan.ok ? `${x.plan.mode}${x.plan.fromDisk ? ', experts from disk' : ''}` : x.plan.reason === 'unknown-model' ? 'no device has the file' : `no: ${x.plan.reason}`, x.plan.ok ? String(x.plan.devices.length) : '', x.plan.tiersGiB ? `${x.plan.tiersGiB.fast} / ${x.plan.tiersGiB.ram} / ${x.plan.tiersGiB.disk}` : '', num(x.plan.estimate, 3), num(x.tokensPerSecond, 3), x.firstTokenMs ?? (x.runs?.[0]?.error?.code || ''), x.warmup ? `${num(((x.warmup.tries.at(-1)?.atMs || 0) + (x.warmup.tries.at(-1)?.ms || 0)) / 1000, 0)}, ${x.warmup.tries.length}${x.warmup.error ? ` (${x.warmup.error.code})` : ''}` : '', devicesList(x.route)])))
      out.push('')
      out.push(setupLine(row.setup))
      out.push('')
    }
    return out.join('\n')
  },

  capacity (r) {
    const out = ['# What a mesh can run', '', r.note, '']
    for (const m of r.meshes) {
      out.push(`## ${m.mix === 'ordinary' ? 'Ordinary devices' : 'Mixed devices'}, ${m.size} (${m.layout === 'home' ? 'one Wi-Fi' : 'homes of five in one city'}${m.mbps ? `, links at ${m.mbps} Mbit/s` : ''})`)
      out.push('')
      out.push(`${Object.entries(m.types).map(([t, n]) => `${n} ${t}`).join(', ')}. The iPhone sees ${m.seen} others; together they lend ${m.lendGiB} GiB, the most any one lends is ${m.mostGiB} GiB.`)
      out.push('')
      out.push(table(['Model', 'Needs GiB', 'One device holds it', 'Plan', 'Devices', 'Estimate tokens/s', 'Ran tokens/s', 'First token (ms)', 'Modeled tokens/s'], Object.entries(m.plans).map(([key, p]) => {
        const run = m.runs[key]
        return [key + (p.only ? ' (plan only)' : ''), num(p.needGiB), p.oneDevice ? 'yes' : 'no', p.ok ? p.mode : p.reason === 'unknown-model' ? 'no device has the file' : `no: ${p.reason}`, p.ok ? String(p.devices.length) : '', num(p.estimate, 2), run ? num(run.tokensPerSecond, 2) : '', run ? String(run.firstTokenMs ?? '') : '', run ? num(run.modeled, 2) : '']
      })))
      out.push('')
      if (m.largest) out.push(`Largest model this mesh runs that no single device holds: ${m.largest.label} (${m.largest.needGiB} GiB), ${m.largest.plan.mode} over ${m.largest.plan.devices.length} devices.`)
      for (const [key, run] of Object.entries(m.runs)) out.push(`- ${key}: ${devicesList(run.route)}`)
      out.push('')
      out.push(setupLine(m.setup))
      out.push('')
    }
    return out.join('\n')
  },

  distance (r) {
    const out = ['# Distance', '', r.note, '']
    const rows = []
    for (const row of r.rows) {
      for (const [key, modes] of Object.entries(row.models)) {
        for (const [mode, m] of Object.entries(modes)) {
          rows.push([row.layout + (row.studio ? ' + Studio' : ''), key, mode, m.plan.ok ? `${m.plan.mode}, ${m.plan.devices.length}` : `no: ${m.plan.reason}`, num(m.plan.estimate, 2), num(m.tokensPerSecond, 2), m.firstTokenMs ?? '', devicesList(m.route)])
        }
      }
    }
    out.push(table(['Mesh', 'Model', 'Asked', 'Plan, devices', 'Estimate tokens/s', 'Ran tokens/s', 'First token (ms)', 'Devices'], rows))
    out.push('')
    out.push('Round trips: ' + Object.entries(r.links).map(([k, v]) => `${v.label} ${v.rtt[0]} to ${v.rtt[1]} ms (${v.how})`).join(', ') + '.')
    return out.join('\n') + '\n'
  },

  load (r) {
    const out = ['# Many requests at once', '', r.note, '']
    out.push(table(['Devices', 'Requests', 'Asking', 'Answers', 'Not answered (busy / too long)', 'Total tokens/s', 'Per request tokens/s (median)', 'First token ms (median)', 'Splits', 'Models'], r.rows.map((row) => [row.size, row.requests || 'mixed', row.askers, row.answers - row.failed, row.errorCounts ? `${row.errorCounts.ERR_BUSY || 0} / ${row.errorCounts.ERR_CONTEXT || 0}` : row.failed, num(row.totalTokensPerSecond), num(row.perRequest?.median), num(row.firstTokenMs?.median, 0), row.splits, Object.entries(row.byModel).map(([k, v]) => `${k} ${v.answers}`).join(', ')])))
    out.push('')
    for (const row of r.rows) out.push(`- ${row.size}, ${row.requests || 'mixed'}: ${setupLine(row.setup)}${row.errors?.length ? ` Errors: ${row.errors.join(', ')}.` : ''}`)
    return out.join('\n') + '\n'
  },

  failures (r) {
    const out = ['# Devices that fail mid-answer', '', r.note, '']
    if (r.sdkCommit) out.push(`peer-llm at ${r.sdkCommit}${r.sdkLabel ? ` (${r.sdkLabel})` : ''}; ${r.seeds} runs a row, each with other devices lost.`, '')
    out.push('Random: any device but those that ask. Busy: the devices running a part of an answer at that moment first. Hit: an answer that moved, failed or paused more than 2 s after the loss.')
    out.push('')
    if (r.groups?.length) {
      const range = (x) => (x ? `${num(x.median, 0)} [${num(x.p10, 0)}, ${num(x.p90, 0)}]` : 'n/a')
      out.push(table(['Devices lost', 'Picked', 'Runs', 'Lost while in use', '70B answers started', 'Finished intact', 'Hit', 'Hit and finished', 'Gap when hit (ms): median [p10, p90]', 'Other answers finished', 'Errors'], r.groups.map((g) => [`${g.kills} of ${r.rows[0].size} (${(g.share * 100).toFixed(0)}%)`, g.pick, g.runs, g.killedInUse, `${g.started} (${g.refused} turned away busy)`, `${g.finished}/${g.started}`, g.hit, `${g.hitFinished}/${g.hit}`, range(g.gapMs), `${g.small.finished}/${g.small.answers}`, g.errors.join(', ') || 'none'])))
      out.push('')
      out.push('The gap in parts, ms from the loss, median [p10, p90]: until the device that asked planned again, until the next word, and what each llama-server started after the loss took to load its parts:')
      out.push('')
      out.push(table(['Devices lost', 'Picked', 'Asker planned again', 'Next word', 'Loading a new llama-server'], r.groups.map((g) => [`${(g.share * 100).toFixed(0)}%`, g.pick, range(g.noticedMs), range(g.nextTokenMs), range(g.loadMs)])))
      out.push('')
    }
    out.push('Every run:')
    out.push('')
    out.push(table(['Devices lost', 'Picked', 'Run', 'In use', '70B answers started', 'Finished intact', 'Hit', 'Gap when hit, median ms', 'Other answers finished', 'Errors'], r.rows.map((row) => [`${row.kills} of ${row.size} (${(row.share * 100).toFixed(0)}%)`, row.pick, row.run ?? 1, row.killedInUse, `${row.big.started ?? row.big.answers} (${row.big.refused ?? 0} turned away busy)`, row.big.finished, row.big.hit, num(row.big.gapMs?.median, 0), `${row.small.finished}/${row.small.answers}`, row.big.errors.join(', ') || 'none'])))
    out.push('')
    return out.join('\n') + '\n'
  },

  cost (r) {
    const out = ['# Frames per request', '', r.note, '']
    out.push(table(['Devices', 'Seen by the asker', 'Delegated: frames', 'Delegated: kB', 'Split: devices', 'Split: frames', 'Split: frames a token', 'Split: MB'], r.rows.map((row) => [row.size, row.seen, row.delegate?.frames ?? 'n/a', num((row.delegate?.bytes || 0) / 1000, 1), row.split?.devices ?? 'n/a', row.split?.frames ?? 'n/a', num(row.split?.framesPerToken, 1), num((row.split?.bytes || 0) / 1e6, 2)])))
    return out.join('\n') + '\n'
  }
}

export function markdown (name, result) {
  const page = PAGES[name]
  const head = `${result.quick ? 'Quick run. ' : ''}${result.date?.slice(0, 10) || ''}, peer-llm ${result.sdk || ''}, ${result.minutes} min.`
  return page ? page(result).replace(/\n/, `\n\n${head}\n`) : JSON.stringify(result, null, 1)
}
