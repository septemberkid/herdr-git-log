export const LANE_W = 12;
export const MAX_LANES = 12;
// Theme color keys, picked by lane so a branch keeps its color down the graph.
export const LANE_COLORS = ["ansi4", "ansi2", "ansi5", "ansi3", "ansi6", "ansi1", "ansi12", "ansi10"];

// Lays out the lanes row by row. Commits must be children-first (git log --topo-order).
// Each row gets line segments [x1, y1, x2, y2, colorIndex] in cell pixels, plus the node position.
export function layoutGraph(commits, rowH) {
  const mid = rowH / 2, x = (j) => j * LANE_W + LANE_W / 2;
  const lanes = [], laneColor = [], rows = [];
  let nextColor = 0, widest = 1;
  const freeLane = () => { const k = lanes.indexOf(null); return k < 0 ? lanes.length : k; };

  for (const c of commits) {
    const before = lanes.slice();
    let i = before.indexOf(c.hash);
    const fresh = i < 0;
    if (fresh) { i = freeLane(); lanes[i] = c.hash; laneColor[i] = nextColor++ % LANE_COLORS.length; }
    const segs = [], color = laneColor[i];

    for (let j = 0; j < before.length; j++) {
      if (before[j] === c.hash && j !== i) { segs.push([x(j), 0, x(i), mid, laneColor[j]]); lanes[j] = null; }
    }
    if (!fresh) segs.push([x(i), 0, x(i), mid, color]);
    for (let j = 0; j < before.length; j++) {
      if (j !== i && before[j] != null && before[j] !== c.hash) segs.push([x(j), 0, x(j), rowH, laneColor[j]]);
    }

    const [first, ...others] = c.parents;
    if (first === undefined) lanes[i] = null;
    else {
      lanes[i] = first;
      segs.push([x(i), mid, x(i), rowH, color]);
      for (const p of others) {
        let k = lanes.indexOf(p);
        if (k < 0) { k = freeLane(); lanes[k] = p; laneColor[k] = nextColor++ % LANE_COLORS.length; }
        segs.push([x(i), mid, x(k), rowH, laneColor[k]]);
      }
    }
    while (lanes.length && lanes[lanes.length - 1] == null) lanes.pop();
    widest = Math.max(widest, before.length, lanes.length, i + 1);
    rows.push({ segs, nodeX: x(i), color });
  }
  const used = Math.min(widest, MAX_LANES);
  return { rows, width: used * LANE_W + 4 };
}
