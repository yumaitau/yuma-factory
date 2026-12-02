// Pure, zero-dependency YAML parser for Factory Blueprints.
// Supports mappings, sequences, quoted strings, block scalars (| |- > >-),
// booleans, numbers, null, inline empty collections ({}, []), inline string arrays, and # comments.

export class YamlSyntaxError extends Error {
  constructor(readonly line: number, message: string) {
    super(`YAML error on line ${line}: ${message}`);
    this.name = 'YamlSyntaxError';
  }
}

type Line = { num: number; indent: number; text: string; raw: string };

function stripComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && raw[i + 1] === "'") { i++; continue; }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i);
  }
  return raw;
}

function unquote(value: string, line: number): string {
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new YamlSyntaxError(line, 'Unterminated single-quoted string.');
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) throw new YamlSyntaxError(line, 'Unterminated double-quoted string.');
    try {
      return JSON.parse(value) as string;
    } catch {
      throw new YamlSyntaxError(line, 'Invalid escape sequence in double-quoted string.');
    }
  }
  return value;
}

function splitFlowItems(inner: string, line: number): string[] {
  const items: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && inner[i + 1] === "'") { i++; continue; }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ',') {
      items.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (quote) throw new YamlSyntaxError(line, 'Unterminated string in inline array.');
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function parseScalar(raw: string, line: number): unknown {
  const value = raw.trim();
  if (!value || value === 'null' || value === '~') return null;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === '{}') return {};
  if (value === '[]') return [];
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowItems(inner, line).map((item) => parseScalar(item, line));
  }
  if (value.startsWith("'") || value.startsWith('"')) return unquote(value, line);
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function findKeyColon(text: string): number {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"') {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "'") {
      if (ch === "'" && text[i + 1] === "'") { i++; continue; }
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ':' && (i === text.length - 1 || text[i + 1] === ' ' || text[i + 1] === '\t')) return i;
  }
  return -1;
}

function isBlockIndicator(value: string): value is '|' | '|-' | '>' | '>-' {
  return value === '|' || value === '|-' || value === '>' || value === '>-';
}

function tokenize(source: string): Line[] {
  const rawLines = source.replace(/\r\n?/g, '\n').split('\n');
  const lines: Line[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (raw.includes('\t') && /^\s*\t/.test(raw)) {
      throw new YamlSyntaxError(i + 1, 'Tabs are not allowed for YAML indentation; use spaces.');
    }
    const indent = raw.match(/^ */)?.[0].length ?? 0;
    const stripped = stripComment(raw.slice(indent)).trimEnd();
    if (!stripped.trim()) continue;
    lines.push({ num: i + 1, indent, text: stripped, raw });
  }
  return lines;
}

export function parseYaml(source: string): unknown {
  if (source.length > 200_000) throw new YamlSyntaxError(1, 'YAML document exceeds 200 KB limit.');
  const rawLines = source.replace(/\r\n?/g, '\n').split('\n');
  const lines = tokenize(source);
  if (!lines.length) return {};

  let pos = 0;

  function readBlockScalar(parentIndent: number, startRawLine: number, style: '|' | '|-' | '>' | '>-'): string {
    const collected: { indent: number; content: string; blank: boolean }[] = [];
    let blockIndent: number | null = null;
    let rawIdx = startRawLine; // 0-based index of the line AFTER the indicator line

    while (rawIdx < rawLines.length) {
      const raw = rawLines[rawIdx];
      const trimmed = raw.trim();
      if (!trimmed) {
        collected.push({ indent: 0, content: '', blank: true });
        rawIdx++;
        continue;
      }
      const indent = raw.match(/^ */)?.[0].length ?? 0;
      if (indent <= parentIndent) break;
      if (blockIndent === null) blockIndent = indent;
      if (indent < blockIndent) break;
      collected.push({ indent, content: raw.slice(blockIndent), blank: false });
      rawIdx++;
    }

    // Advance token pointer past all consumed raw lines.
    while (pos < lines.length && lines[pos].num <= rawIdx) pos++;

    // Trim trailing blank lines for strip chomping; keep single trailing newline otherwise.
    while (collected.length && collected[collected.length - 1].blank) collected.pop();
    if (!collected.length) return '';

    const folded = style.startsWith('>');
    if (!folded) return collected.map((entry) => entry.content).join('\n');

    const parts: string[] = [];
    for (let i = 0; i < collected.length; i++) {
      const cur = collected[i];
      if (cur.blank) {
        parts.push('\n');
      } else {
        if (i > 0 && !collected[i - 1].blank) parts.push(' ');
        parts.push(cur.content);
      }
    }
    return parts.join('');
  }

  function parseValue(minIndent: number): unknown {
    if (pos >= lines.length) return null;
    const line = lines[pos];
    if (line.indent < minIndent) return null;
    if (line.text === '-' || line.text.startsWith('- ')) return parseSequence(line.indent);
    if (findKeyColon(line.text) >= 0) return parseMapping(line.indent);
    pos++;
    return parseScalar(line.text, line.num);
  }

  function parseSequence(seqIndent: number): unknown[] {
    const result: unknown[] = [];
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) throw new YamlSyntaxError(line.num, 'Unexpected indentation in list.');
      if (line.text !== '-' && !line.text.startsWith('- ')) break;

      const afterDash = line.text.slice(1).trim();
      pos++;
      if (!afterDash) {
        result.push(parseValue(seqIndent + 1));
        continue;
      }
      if (isBlockIndicator(afterDash)) {
        result.push(readBlockScalar(seqIndent, line.num, afterDash));
        continue;
      }
      const colon = findKeyColon(afterDash);
      if (colon >= 0) {
        // Inline mapping item starting on the `- ` line (e.g. `- stage: spec\n  when: ...`).
        const itemIndent = line.indent + line.text.indexOf(afterDash);
        const obj: Record<string, unknown> = {};
        const key = unquote(afterDash.slice(0, colon).trim(), line.num);
        const rest = afterDash.slice(colon + 1).trim();
        obj[key] = resolveMappingValue(rest, line.num, itemIndent);
        while (pos < lines.length && lines[pos].indent >= itemIndent) {
          if (lines[pos].indent > itemIndent) {
            throw new YamlSyntaxError(lines[pos].num, 'Unexpected indentation inside list item.');
          }
          if (lines[pos].text === '-' || lines[pos].text.startsWith('- ')) break;
          readMappingEntry(obj, itemIndent);
        }
        result.push(obj);
      } else {
        result.push(parseScalar(afterDash, line.num));
      }
    }
    return result;
  }

  function resolveMappingValue(rest: string, lineNum: number, keyIndent: number): unknown {
    if (!rest) {
      if (pos < lines.length && lines[pos].indent > keyIndent) return parseValue(lines[pos].indent);
      if (pos < lines.length && lines[pos].indent === keyIndent && (lines[pos].text === '-' || lines[pos].text.startsWith('- '))) {
        return parseSequence(keyIndent);
      }
      return null;
    }
    if (isBlockIndicator(rest)) return readBlockScalar(keyIndent, lineNum, rest);
    return parseScalar(rest, lineNum);
  }

  function readMappingEntry(target: Record<string, unknown>, mapIndent: number) {
    const line = lines[pos];
    const colon = findKeyColon(line.text);
    if (colon < 0) throw new YamlSyntaxError(line.num, `Expected "key: value" entry, got "${line.text}".`);
    const rawKey = line.text.slice(0, colon).trim();
    if (!rawKey) throw new YamlSyntaxError(line.num, 'Empty mapping key.');
    const key = unquote(rawKey, line.num);
    const rest = line.text.slice(colon + 1).trim();
    pos++;
    target[key] = resolveMappingValue(rest, line.num, mapIndent);
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) throw new YamlSyntaxError(line.num, 'Unexpected indentation in mapping.');
      if (line.text === '-' || line.text.startsWith('- ')) break;
      readMappingEntry(result, mapIndent);
    }
    return result;
  }

  const root = parseValue(lines[0].indent);
  if (pos < lines.length) throw new YamlSyntaxError(lines[pos].num, 'Unexpected trailing content.');
  return root;
}
