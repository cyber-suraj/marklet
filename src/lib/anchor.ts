import type { TextAnchor } from './types';

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'SELECT', 'OPTION', 'HEAD', 'META', 'LINK', 'TITLE']);
const CONTEXT_LEN = 32;

export interface TextNodeMap {
  text: string;
  nodes: { node: Text; start: number; end: number }[];
}

/** Concatenate all visible text nodes with their document offsets. */
export function buildTextMap(root: Node): TextNodeMap {
  const nodes: TextNodeMap['nodes'] = [];
  let text = '';
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = (node as Text).parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
      // Do not reject [data-marklet] text: highlight wrappers keep the same
      // characters, and excluding them shifted every later offset / made saved
      // anchors unresolvable once a page was highlighted.
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      // visibility check is expensive; rely on offsetParent for elements
      if (parent.offsetParent === null && parent.tagName !== 'BODY' && getComputedStyle(parent).position !== 'fixed') {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let n: Node | null;
  while ((n = walker.nextNode())) {
    const t = n as Text;
    const value = t.nodeValue ?? '';
    nodes.push({ node: t, start: text.length, end: text.length + value.length });
    text += value;
  }
  return { text, nodes };
}

/**
 * Serialize a live selection into a robust text anchor.
 * Selections may span multiple text nodes (paragraphs, inline tags); range.toString()
 * can differ from the concatenated text map, so we anchor on the first visible chunk
 * and verify it exists in the map. Highlight recovery then covers the leading part
 * even when the tail spans complex DOM.
 */
export function captureAnchor(range: Range, map: TextNodeMap): TextAnchor | undefined {
  const full = range.toString();
  if (!full.trim()) return undefined;
  const startNode = range.startContainer;
  if (startNode.nodeType !== Node.TEXT_NODE) return undefined;
  const entry = map.nodes.find((e) => e.node === startNode);
  if (!entry) return undefined;
  const textOffset = entry.start + range.startOffset;

  // candidate 1: the full selection text, if it matches the map verbatim
  // candidate 2: the remainder of the start text node (single-node chunk)
  const nodeRemainder = (startNode.nodeValue ?? '').slice(range.startOffset);
  const candidates = [full, nodeRemainder].filter((s) => s.trim().length > 0);
  for (const exact of candidates) {
    if (map.text.slice(textOffset, textOffset + exact.length) === exact) {
      return {
        exact,
        prefix: map.text.slice(Math.max(0, textOffset - CONTEXT_LEN), textOffset),
        suffix: map.text.slice(textOffset + exact.length, textOffset + exact.length + CONTEXT_LEN),
        textOffset,
      };
    }
  }
  // last resort: search the leading 60 chars anywhere near the offset
  const head = nodeRemainder.trim().slice(0, 60);
  if (head.length >= 8) {
    const idx = map.text.indexOf(head, Math.max(0, textOffset - 200));
    if (idx !== -1) {
      return {
        exact: head,
        prefix: map.text.slice(Math.max(0, idx - CONTEXT_LEN), idx),
        suffix: map.text.slice(idx + head.length, idx + head.length + CONTEXT_LEN),
        textOffset: idx,
      };
    }
  }
  return undefined;
}

export interface ResolvedAnchor {
  /** Ranges per text node (a quote may span multiple nodes) */
  parts: { node: Text; startOffset: number; endOffset: number }[];
  offset: number;
}

/** Score a candidate occurrence by context agreement. */
function contextScore(map: TextNodeMap, offset: number, anchor: TextAnchor): number {
  let score = 0;
  const pre = map.text.slice(Math.max(0, offset - CONTEXT_LEN), offset);
  const suf = map.text.slice(offset + anchor.exact.length, offset + anchor.exact.length + CONTEXT_LEN);
  if (anchor.prefix && pre.endsWith(anchor.prefix)) score += 4;
  else if (anchor.prefix && anchor.prefix.length >= 4 && pre.includes(anchor.prefix.slice(-8))) score += 1;
  if (anchor.suffix && suf.startsWith(anchor.suffix)) score += 4;
  else if (anchor.suffix && anchor.suffix.length >= 4 && suf.includes(anchor.suffix.slice(0, 8))) score += 1;
  return score;
}

/** Resolve an anchor against the current document; null when page changed beyond recovery. */
export function resolveAnchor(anchor: TextAnchor, map: TextNodeMap): ResolvedAnchor | null {
  const { exact } = anchor;
  if (!exact) return null;
  // Fast path: stored offset still matches. Even then, compare context when the
  // page may have shifted: a different occurrence with intact prefix/suffix is
  // a better match than an offset that now lands on unrelated look-alike text.
  let best: { offset: number; score: number } | null = null;
  if (map.text.slice(anchor.textOffset, anchor.textOffset + exact.length) === exact) {
    const fastScore = contextScore(map, anchor.textOffset, anchor);
    // One matching side is not decisive when both sides were captured. Only
    // skip the search if no other occurrence could have a better score.
    const maxScore = (anchor.prefix ? 4 : 0) + (anchor.suffix ? 4 : 0);
    if (fastScore === maxScore) return makeParts(map, anchor.textOffset, exact.length);
    best = { offset: anchor.textOffset, score: fastScore };
  }
  // search all occurrences, pick best context score, tie-break by distance to stored offset
  let idx = map.text.indexOf(exact);
  while (idx !== -1) {
    const score = contextScore(map, idx, anchor);
    const dist = Math.abs(idx - anchor.textOffset);
    if (
      !best ||
      score > best.score ||
      (score === best.score && dist < Math.abs(best.offset - anchor.textOffset))
    ) {
      best = { offset: idx, score };
    }
    idx = map.text.indexOf(exact, idx + 1);
  }
  if (!best) return null;
  return makeParts(map, best.offset, exact.length);
}

function makeParts(map: TextNodeMap, offset: number, length: number): ResolvedAnchor | null {
  const end = offset + length;
  const parts: ResolvedAnchor['parts'] = [];
  for (const e of map.nodes) {
    if (e.end <= offset) continue;
    if (e.start >= end) break;
    const s = Math.max(offset, e.start) - e.start;
    const t = Math.min(end, e.end) - e.start;
    if (t > s) parts.push({ node: e.node, startOffset: s, endOffset: t });
  }
  return parts.length ? { parts, offset } : null;
}
