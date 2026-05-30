export type SourceMap = {
  version: number;
  sources: string[];
  sourcesContent?: (string | null)[];
  mappings: string;
  file?: string;
  sourceRoot?: string;
};

type GeneratedMapping = {
  genLine: number;
  genCol: number;
  sourceIdx?: number;
  sourceLine?: number;
  sourceCol?: number;
};

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_INDEX = new Map<string, number>();
for (let i = 0; i < B64.length; i++) B64_INDEX.set(B64[i] as string, i);

export function decodeVlq(input: string, start: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let i = start;
  while (i < input.length) {
    const ch = input[i] as string;
    const digit = B64_INDEX.get(ch);
    if (digit === undefined) throw new Error(`Bad VLQ char at ${i}: ${ch}`);
    i++;
    const cont = digit & 32;
    const data = digit & 31;
    result += data << shift;
    shift += 5;
    if (!cont) break;
  }
  const negative = result & 1;
  result >>>= 1;
  return { value: negative ? -result : result, next: i };
}

export function decodeMappings(mappings: string): GeneratedMapping[] {
  const out: GeneratedMapping[] = [];
  const lines = mappings.split(";");
  let sourceIdx = 0;
  let sourceLine = 0;
  let sourceCol = 0;
  for (let genLine = 0; genLine < lines.length; genLine++) {
    const line = lines[genLine];
    if (!line) continue;
    const segments = line.split(",");
    let genCol = 0;
    for (const seg of segments) {
      if (!seg) continue;
      let i = 0;
      const dGenCol = decodeVlq(seg, i); i = dGenCol.next; genCol += dGenCol.value;
      if (i >= seg.length) { out.push({ genLine, genCol }); continue; }
      const dSourceIdx = decodeVlq(seg, i); i = dSourceIdx.next; sourceIdx += dSourceIdx.value;
      const dSourceLine = decodeVlq(seg, i); i = dSourceLine.next; sourceLine += dSourceLine.value;
      const dSourceCol = decodeVlq(seg, i); i = dSourceCol.next; sourceCol += dSourceCol.value;
      out.push({ genLine, genCol, sourceIdx, sourceLine, sourceCol });
    }
  }
  return out;
}

export function parseSourceMap(text: string): SourceMap {
  return JSON.parse(text) as SourceMap;
}

export function parseDataUriSourceMap(uri: string): SourceMap | null {
  const m = /^data:application\/json(?:;[^,]*)?;base64,(.+)$/.exec(uri);
  if (m && m[1]) return parseSourceMap(Buffer.from(m[1], "base64").toString("utf8"));
  const m2 = /^data:application\/json(?:;[^,]*)?,(.+)$/.exec(uri);
  if (m2 && m2[1]) return parseSourceMap(decodeURIComponent(m2[1]));
  return null;
}

/** Match a requested URL/path against a source map source path.
 *  Accepts either exact match or suffix match (so "app.component.ts" matches "src/app/app.component.ts"). */
export function matchSourceIndex(sources: string[], requested: string): number {
  let exact = sources.indexOf(requested);
  if (exact >= 0) return exact;
  let best = -1;
  let bestLen = -1;
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    if (!s) continue;
    if (s === requested || s.endsWith("/" + requested) || requested.endsWith("/" + s)) {
      if (s.length > bestLen) { best = i; bestLen = s.length; }
    }
  }
  return best;
}

/** Find the first generated location that maps to (sourceIdx, sourceLine).
 *  Prefers the smallest (genLine, genCol). Returns null if no mapping exists. */
export function findGeneratedLocation(map: SourceMap, sourcePath: string, sourceLine: number): { genLine: number; genCol: number; sourceIdx: number } | null {
  const idx = matchSourceIndex(map.sources, sourcePath);
  if (idx < 0) return null;
  const mappings = decodeMappings(map.mappings);
  let best: GeneratedMapping | null = null;
  for (const m of mappings) {
    if (m.sourceIdx !== idx) continue;
    if (m.sourceLine !== sourceLine) continue;
    if (!best || m.genLine < best.genLine || (m.genLine === best.genLine && m.genCol < best.genCol)) best = m;
  }
  return best ? { genLine: best.genLine, genCol: best.genCol, sourceIdx: idx } : null;
}

/** Return the sourcesContent entry for a given source path, or null. */
export function getSourceContent(map: SourceMap, sourcePath: string): string | null {
  const idx = matchSourceIndex(map.sources, sourcePath);
  if (idx < 0) return null;
  return map.sourcesContent?.[idx] ?? null;
}
