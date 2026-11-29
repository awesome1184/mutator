// Turntable rings should carry at least one wall so a spin changes routes.
y one tile farther than the courier can walk in the
  // same number of moves. Build a short, clear push line on the start side of
  // the lock divider so both mutations participate in the optimal solution.
  const crates = p.crates ?? [];
  const keys = p.keys ?? [];
  if (has('CRATES') && has('KEYS') && crates.length > 0 && keys.length > 0) {
    const oldCrate = toIdx(crates[0] as Coord);
    const oldKey = toIdx(keys[0] as Coord);
    b.occ[oldCrate] = 0;
    b.occ[oldKey] = 0;

    let chosen: { crate: number; key: number; path: number[] } | null = null;
    for (const d of rng.shuffle(DIR_LIST)) {
      for (const distance of [3, 4]) {
        const path: number[] = [];
        let cur = start;
        let clear = true;
        for (let n = 0; n < distance; n++) {
          cur = stepIdx(cur, d);
          if (
            cur < 0 ||
            b.wall[cur] ||
            b.occ[cur] ||
            b.ring[cur] ||
            b.gaps.includes(cur) ||
            (startSide !== 0 && b.sideOf(cur) !== startSide)
          ) {
            clear = false;
            break;
          }
          path.push(cur);
        }
        if (clear && path.length === distance) {
          chosen = {
            crate: path[distance - 2] as number,
            key: path[distance - 1] as number,
            path
          };
          break;
        }
      }
      if (chosen) break;
    }

    if (!chosen) {
      b.occ[oldCrate] = 1;
      b.occ[oldKey] = 1;
      return null;
    }
    crates[0] = toCoord(chosen.crate);
    keys[0] = toCoord(chosen.key);
    p.crates = crates;
    p.keys = keys;
    // Reserve the approach as well as both objects from later wall placement.
    for (const i of chosen.path) b.occ[i] = 1;
  }

  // 10. Extra walls, fewer when the mutations already block a lot.
  const blockers = mutations.filter((m) =>
    ['KEYS', 'PAINT', 'MUD', 'CRATES', 'DECAY', 'INFECTION', 'PHASE_GATES', 'BLAST_DOORS', 'TURNTABLES', 'MAGNETISM', 'TETHER_PYLON', 'AFTERIMAGE', 'ECHO', 'ONE_WAY_GATES', 'PULSE_BEAM', 'FLOOD', 'PHASE_LAYERS'].includes(m)
  ).length;
  const [wMin, wMax] = tier.walls;
  const extra = Math.max(0, rng.int(wMin, wMax + 1) - blockers - (style === 'divider' ? 3 : 0));
  for (let k = 0; k < extra; k++) {
    const w = claim(b, undefined, true);
    if (w < 0) break;
    setWall(w);