/**
 * Сеть доверия.
 *
 * Доверие здесь субъективно и считается на клиенте от вашего же ключа: это
 * единственный способ, при котором децентрализованная система не требует
 * «главного сервера репутации». Основа — персонализированный PageRank по графу
 * подписок NIP-02 (kind 3).
 *
 * Почему PageRank, а не подсчёт путей:
 *  - кольцо из тысячи сирийских аккаунтов, подписанных друг на друга, не получает
 *    доверия, потому что масса ходит по кругу и нормируется на исходящие степени;
 *  - чтобы подняться, нужно получить входящее ребро от узла, которому доверяете вы
 *    или те, кому доверяете вы;
 *  - масса убывает с расстоянием естественным образом (коэффициент затухания).
 *
 * Дополнительно считается кратчайшее расстояние по графу — оно показывается в
 * интерфейсе и используется, когда PageRank даёт неоднозначный результат.
 */

export interface TrustNode {
  pubkey: string;
  /** Нормированное доверие 0..1, где 1 — вы сами или прямой контакт. */
  trust: number;
  /** Кратчайшее расстояние по направленным рёбрам подписок от вас; -1 — недостижим. */
  distance: number;
  /** Сырая масса PageRank до нормировки (для отладки и объяснений). */
  mass: number;
  /** Сколько путей длины <= 2 ведёт к узлу (для подсказки «общих знакомых»). */
  shortPaths: number;
  /** Вы подписаны на этого человека. */
  follows: boolean;
  /** Этот человек подписан на вас. */
  followsYou: boolean;
}

export type TrustTier = 'self' | 'trusted' | 'known' | 'weak' | 'unknown';

export interface TrustSnapshot {
  /** Ключ, от которого считалось доверие. */
  root: string | null;
  /** Сколько узлов в графе. */
  size: number;
  /** Узлы, отсортированные по убыванию доверия. */
  nodes: TrustNode[];
  /** Быстрый доступ по ключу. */
  byKey: Map<string, TrustNode>;
  /** Время расчёта. */
  computedAt: number;
  /** Сколько итераций реально выполнено. */
  iterations: number;
}

export interface TrustGraphInput {
  /** Граф подписок: автор → список тех, на кого он подписан (NIP-02, kind 3). */
  follows: Map<string, Iterable<string>>;
  /** Корень доверия: ваш ключ. null — доверие не считается, все «неизвестные». */
  root: string | null;
  /** Значения по умолчанию для узлов вне графа. */
  alpha?: number;
  maxIterations?: number;
  tolerance?: number;
}

export const DEFAULT_ALPHA = 0.85;
const MAX_ITERATIONS = 60;
const TOLERANCE = 1e-9;

interface Csr {
  keys: string[];
  index: Map<string, number>;
  offsets: Uint32Array;
  targets: Uint32Array;
}

function buildCsr(follows: Map<string, Iterable<string>>): Csr {
  const index = new Map<string, number>();
  const ensure = (key: string): number => {
    const existing = index.get(key);
    if (existing !== undefined) return existing;
    const next = index.size;
    index.set(key, next);
    return next;
  };
  for (const [author, targets] of follows) {
    ensure(author);
    for (const target of targets) ensure(target);
  }

  const keys = Array.from(index.keys());
  const counts = new Uint32Array(keys.length);
  // Дедупликация рёбер: подписка на одного человека дважды не должна давать двойной вес.
  const edges: Array<[number, number]> = [];
  const seen = new Set<string>();
  for (const [author, targets] of follows) {
    const from = index.get(author) as number;
    for (const target of targets) {
      if (target === author) continue;
      const to = index.get(target) as number;
      const edgeKey = `${from}:${to}`;
      if (seen.has(edgeKey)) continue;
      seen.add(edgeKey);
      edges.push([from, to]);
      counts[from] = (counts[from] as number) + 1;
    }
  }

  const offsets = new Uint32Array(keys.length + 1);
  for (let node = 0; node < keys.length; node += 1) {
    offsets[node + 1] = (offsets[node] as number) + (counts[node] as number);
  }
  const targets = new Uint32Array(edges.length);
  const cursor = offsets.slice(0, keys.length);
  for (const [from, to] of edges) {
    targets[cursor[from] as number] = to;
    cursor[from] = (cursor[from] as number) + 1;
  }
  return { keys, index, offsets, targets };
}

/**
 * Расстояния только по направленным рёбрам «я подписан на». Обратные рёбра не
 * учитываются намеренно: иначе спамер, подписавшийся на вас, оказался бы на
 * расстоянии 1 и получил бы максимальное доверие. Подписка на вас — не сигнал
 * доверия, сигнал — ваша подписка на него.
 */
function breadthFirstDistances(csr: Csr, rootIndex: number): Int32Array {
  const distances = new Int32Array(csr.keys.length).fill(-1);
  distances[rootIndex] = 0;
  let frontier = [rootIndex];
  let depth = 0;
  while (frontier.length > 0 && depth < 64) {
    const next: number[] = [];
    const push = (candidate: number | undefined): void => {
      if (candidate === undefined) return;
      if (distances[candidate] !== -1) return;
      distances[candidate] = depth + 1;
      next.push(candidate);
    };
    for (const node of frontier) {
      for (let edge = csr.offsets[node] as number; edge < (csr.offsets[node + 1] as number); edge += 1) {
        push(csr.targets[edge]);
      }
    }
    frontier = next;
    depth += 1;
  }
  return distances;
}

/**
 * Персонализированный PageRank с возвратом в корень.
 * Масса, утёкшая в «висячие» узлы без исходящих рёбер, возвращается корню.
 */
export function computeTrust(input: TrustGraphInput): TrustSnapshot {
  const alpha = input.alpha ?? DEFAULT_ALPHA;
  const maxIterations = input.maxIterations ?? MAX_ITERATIONS;
  const tolerance = input.tolerance ?? TOLERANCE;
  const computedAt = Date.now();

  const emptySnapshot = (): TrustSnapshot => ({
    root: input.root,
    size: 0,
    nodes: [],
    byKey: new Map(),
    computedAt,
    iterations: 0,
  });

  if (!input.root) return emptySnapshot();
  const csr = buildCsr(input.follows);
  const rootIndex = csr.index.get(input.root);
  if (rootIndex === undefined) return emptySnapshot();

  const size = csr.keys.length;
  const outDegree = new Float64Array(size);
  for (let node = 0; node < size; node += 1) {
    outDegree[node] = (csr.offsets[node + 1] as number) - (csr.offsets[node] as number);
  }

  let rank = new Float64Array(size);
  let next = new Float64Array(size);
  rank[rootIndex] = 1;

  let iterations = 0;
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    next = new Float64Array(size);
    let dangling = 0;
    for (let node = 0; node < size; node += 1) {
      const mass = rank[node] as number;
      if (mass === 0) continue;
      const degree = outDegree[node] as number;
      if (degree === 0) {
        dangling += mass;
        continue;
      }
      const share = (alpha * mass) / degree;
      for (let edge = csr.offsets[node] as number; edge < (csr.offsets[node + 1] as number); edge += 1) {
        const target = csr.targets[edge] as number;
        next[target] = (next[target] as number) + share;
      }
    }
    next[rootIndex] = (next[rootIndex] as number) + (1 - alpha) + alpha * dangling;

    let delta = 0;
    for (let node = 0; node < size; node += 1) {
      delta += Math.abs((next[node] as number) - (rank[node] as number));
    }
    rank = next;
    iterations = iteration + 1;
    if (delta < tolerance) break;
  }

  const distances = breadthFirstDistances(csr, rootIndex);

  // Нормировка: доверие прямых контактов (расстояние 1) принимается за 0.85,
  // узел тем ближе к 1, чем ближе масса к массе прямых контактов.
  let directMass = 0;
  let directCount = 0;
  for (let node = 0; node < size; node += 1) {
    if (distances[node] === 1) {
      directMass += rank[node] as number;
      directCount += 1;
    }
  }
  const reference = directCount > 0 ? directMass / directCount : 0;

  const nodes: TrustNode[] = [];
  const byKey = new Map<string, TrustNode>();
  const directSet = new Set<number>();
  for (let edge = csr.offsets[rootIndex] as number; edge < (csr.offsets[rootIndex + 1] as number); edge += 1) {
    directSet.add(csr.targets[edge] as number);
  }
  // Кто подписан на вас: нужно только для отображения, на доверие не влияет.
  const followsRoot = new Set<number>();
  for (let node = 0; node < size; node += 1) {
    for (let edge = csr.offsets[node] as number; edge < (csr.offsets[node + 1] as number); edge += 1) {
      if (csr.targets[edge] === rootIndex) followsRoot.add(node);
    }
  }

  for (let node = 0; node < size; node += 1) {
    const pubkey = csr.keys[node] as string;
    const distance = distances[node] as number;
    const mass = rank[node] as number;
    let trust = 0;
    if (node === rootIndex) trust = 1;
    else if (distance === 1) trust = 0.85;
    else if (reference > 0) trust = Math.min(0.8, 0.8 * Math.min(1, mass / reference));
    else trust = 0;
    if (distance < 0) trust = 0;

    const entry: TrustNode = {
      pubkey,
      trust,
      distance,
      mass,
      shortPaths: 0,
      follows: directSet.has(node),
      followsYou: followsRoot.has(node),
    };
    nodes.push(entry);
    byKey.set(pubkey, entry);
  }

  // Короткие пути: подписки в обе стороны на глубине не более 2. Помогает показать
  // «у вас N общих знакомых», не раскрывая весь граф.
  const neighbours = new Map<number, Set<number>>();
  for (let node = 0; node < size; node += 1) {
    const set = new Set<number>();
    for (let edge = csr.offsets[node] as number; edge < (csr.offsets[node + 1] as number); edge += 1) {
      set.add(csr.targets[edge] as number);
    }
    neighbours.set(node, set);
  }
  const direct = neighbours.get(rootIndex) ?? new Set<number>();
  for (const neighbour of direct) {
    for (const second of neighbours.get(neighbour) ?? []) {
      if (second === rootIndex) continue;
      const entry = nodes[second];
      if (entry) entry.shortPaths += 1;
    }
  }

  nodes.sort((left, right) => right.trust - left.trust || left.distance - right.distance);
  return { root: input.root, size, nodes, byKey, computedAt, iterations };
}

export function tierOf(trust: number, distance: number): TrustTier {
  if (distance === 0) return 'self';
  if (trust >= 0.6) return 'trusted';
  if (trust >= 0.15) return 'known';
  if (trust > 0) return 'weak';
  return 'unknown';
}

export const TIER_LABEL: Record<TrustTier, string> = {
  self: 'вы',
  trusted: 'доверенный',
  known: 'знакомый',
  weak: 'слабый',
  unknown: 'неизвестный',
};

/** Доверие узла по снимку: 0, если узел вне графа. */
export function trustOf(snapshot: TrustSnapshot, pubkey: string): number {
  return snapshot.byKey.get(pubkey)?.trust ?? 0;
}

export function distanceOf(snapshot: TrustSnapshot, pubkey: string): number {
  return snapshot.byKey.get(pubkey)?.distance ?? -1;
}
